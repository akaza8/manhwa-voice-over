import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const fixture = "http://127.0.0.1:8765";
const backend = "http://127.0.0.1:8000/process-panel";
const imageUrl = `${fixture}/panel-a.png`;
const limit = 8 * 1024 * 1024;
const bytes = readFileSync(new URL("./fixtures/panel-a.png", import.meta.url));
const route = `${fixture}/scroll.html`;
const sender = { id: "extension", frameId: 0, url: route, tab: { id: 15, url: route } };
const request = { type: "process", generation: 0, sequenceId: 0, imageUrl };
const audio = { status: "audio", mimeType: "audio/wav", audioBase64: "UklGRg==" };

function load(filename) {
  return readFileSync(new URL(`../${filename}`, import.meta.url), "utf8");
}

function setup(fetch, overrides = {}, updateSessionRules) {
  const replies = [];
  const timers = new Map();
  let timerId = 0;
  let onConnect;
  const context = createContext({
    AbortController, URL, Blob, FormData, fetch,
    setTimeout(callback, ms) {
      assert.equal(ms, 30_000);
      timers.set(++timerId, callback);
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    importScripts: (filename) => runInContext(load(filename), context),
    chrome: {
      runtime: {
        id: "extension",
        onConnect: { addListener: (listener) => { onConnect = listener; } },
      },
      declarativeNetRequest: { updateSessionRules },
    },
  });
  runInContext(load("background.js"), context);
  const port = {
    name: "manhwa-panels",
    sender: { ...sender, ...overrides },
    onMessage: { addListener: (listener) => { port.send = listener; } },
    onDisconnect: { addListener: (listener) => { port.onClose = listener; } },
    disconnect: () => { port.closed = true; port.onClose?.(); },
    postMessage: (message) => replies.push(structuredClone(message)),
  };
  onConnect(port);
  return { port, replies, timers };
}

test("worker fetches from the fixture and sends one binary multipart field to the fixed backend", async () => {
  const urls = [];
  const { port, replies } = setup(async (url, options) => {
    urls.push(url);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.signal.aborted, false);
    if (url === imageUrl) return new Response(bytes);
    assert.equal(url, backend);
    assert.equal(options.method, "POST");
    assert.deepEqual([...options.body.keys()], ["image"]);
    assert.deepEqual(Buffer.from(await options.body.get("image").arrayBuffer()), bytes);
    return Response.json(audio);
  });
  await port.send({ ...request, generation: 3, sequenceId: 5 });
  assert.deepEqual(urls, [imageUrl, backend]);
  assert.deepEqual(replies, [{ type: "result", generation: 3, sequenceId: 5, result: audio }]);
});

test("rejects out-of-scope senders, malformed messages and images outside the reader allowlist", async () => {
  const fetches = [];
  const rejectFetch = (url) => {
    fetches.push(url);
    throw new Error("unexpected fetch");
  };
  for (const overrides of [
    { url: `${route}.bak` }, { tab: { id: 15, url: backend } }, { frameId: 1 },
    { id: "another-extension" }, { tab: undefined },
  ]) {
    const { port } = setup(rejectFetch, overrides);
    assert.equal(port.closed, true);
    assert.equal(port.send, undefined);
  }
  const { port, replies } = setup(rejectFetch);
  await port.send({ ...request, generation: Number.MAX_SAFE_INTEGER + 1 });
  await port.send({ ...request, sequenceId: -1 });
  await port.send({ ...request, extra: true });
  assert.deepEqual(replies, []);
  for (const url of [
    backend, "https://example.com/panel.png", "data:image/png;base64,AAAA",
    `${fixture}/panel-c.png?placeholder=1`, "http://name@127.0.0.1:8765/panel-a.png",
  ]) {
    await port.send({ ...request, imageUrl: url });
    assert.deepEqual(replies.at(-1).result, { status: "error", code: "image_fetch_failed" });
  }
  assert.equal(replies.length, 5);
  assert.deepEqual(fetches, []);
});

test("WEBTOON viewer permits only its panel CDN and scopes the referrer to extension GET requests", async () => {
  const chapter = "https://www.webtoons.com/en/drama/example/episode-1/viewer?title_no=6751&episode_no=1";
  const cdn = "https://webtoon-phinf.pstatic.net";
  const panel = `${cdn}/panel.jpg?type=q90`;
  const urls = [];
  const rules = [];
  const mockFetch = async (url, { credentials, redirect }) => {
    urls.push(url);
    assert.equal(credentials, "omit");
    assert.equal(redirect, "error");
    assert.equal(rules.length, 1);
    return url === panel ? new Response(bytes) : Response.json(audio);
  };
  for (const url of [chapter.split("?")[0], chapter.replace("/viewer", "/list")]) {
    assert.equal(setup(mockFetch, { url, tab: { id: 15, url } }).port.closed, true);
  }
  const { port, replies } = setup(mockFetch, { url: chapter, tab: { id: 15, url: chapter } },
    async (change) => rules.push(structuredClone(change)));
  for (const rejectedUrl of [imageUrl, `${cdn}.example.com/panel.jpg`,
    "https://webtoons-static.pstatic.net/image/bg_transparency.png"]) {
    await port.send({ ...request, imageUrl: rejectedUrl });
    assert.equal(replies.at(-1).result.code, "image_fetch_failed");
  }
  assert.deepEqual(urls, []);
  await port.send({ ...request, imageUrl: panel });
  await port.send({ ...request, sequenceId: 1, imageUrl: panel });
  assert.deepEqual(urls, [panel, backend, panel, backend]);
  assert.equal(rules.length, 1);
  const [rule] = rules[0].addRules;
  assert.deepEqual(rule.condition, {
    urlFilter: `|${cdn}/`, initiatorDomains: ["extension"],
    resourceTypes: ["xmlhttprequest"], requestMethods: ["get"],
  });
  assert.deepEqual(rule.action.requestHeaders, [{
    header: "referer", operation: "set", value: "https://www.webtoons.com/",
  }]);
  assert.deepEqual(replies.at(-1).result, audio);
});

test("rejects oversized streams and advertised oversized images before posting to the backend", async () => {
  for (const advertised of [false, true]) {
    let cancelled = false;
    const urls = [];
    const body = new ReadableStream({
      start(controller) {
        if (!advertised) {
          controller.enqueue(new Uint8Array(limit));
          controller.enqueue(new Uint8Array(1));
        }
      },
      cancel() { cancelled = true; },
    });
    const { port, replies } = setup(async (url) => {
      urls.push(url);
      return new Response(body, { headers: advertised ? { "Content-Length": limit + 1 } : {} });
    });
    await port.send(request);
    assert.deepEqual(urls, [imageUrl]);
    assert.equal(cancelled, true);
    assert.deepEqual(replies[0].result, { status: "error", code: "image_fetch_failed" });
  }
});

test("preserves valid skip and backend error results and maps malformed responses", async () => {
  const skip = { status: "skipped", reason: "silent" };
  const busy = { status: "error", code: "busy" };
  const unreachable = { status: "error", code: "backend_unreachable" };
  const cases = [
    [Response.json(skip), skip],
    [Response.json(busy, { status: 503 }), busy],
    [Response.json({ ...audio, audioBase64: "bad!" }), unreachable],
    [Response.json({ ...skip, extra: true }), unreachable],
    [new Response("not JSON"), unreachable],
  ];
  for (const [response, expected] of cases) {
    const { port, replies } = setup(async (url) => url === imageUrl ? new Response(bytes) : response);
    await port.send(request);
    assert.deepEqual(replies[0].result, expected);
  }
});

test("cancels an old generation, suppresses its result and accepts the next generation", async () => {
  let firstSignal;
  const { port, replies } = setup(async (url, { signal }) => {
    if (!firstSignal) {
      firstSignal = signal;
      return new Promise((resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    return url === imageUrl ? new Response(bytes) : Response.json(audio);
  });
  const first = port.send(request);
  await port.send({ type: "cancel", generation: 0 });
  await first;
  await port.send(request);
  assert.equal(firstSignal.aborted, true);
  assert.deepEqual(replies, []);
  await port.send({ ...request, generation: 1 });
  assert.deepEqual(replies, [{ type: "result", generation: 1, sequenceId: 0, result: audio }]);
});

test("disconnect aborts all three backend POSTs and a fourth job receives busy", async () => {
  const backendSignals = [];
  let announceStart;
  const started = new Promise((resolve) => { announceStart = resolve; });
  const { port, replies, timers } = setup(async (url, { signal }) => {
    if (url === imageUrl) return new Response(bytes);
    backendSignals.push(signal);
    if (backendSignals.length === 3) announceStart();
    return new Promise((resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const outstanding = [0, 1, 2].map((sequenceId) => port.send({ ...request, sequenceId }));
  await started;
  await port.send({ ...request, sequenceId: 3 });
  port.disconnect();
  await Promise.all(outstanding);
  assert.equal(backendSignals.every((signal) => signal.aborted), true);
  assert.equal(timers.size, 0);
  assert.deepEqual(replies, [{
    type: "result", generation: 0, sequenceId: 3, result: { status: "error", code: "busy" },
  }]);
});

test("one deadline spans image fetch and backend response and suppresses late completion", async () => {
  let finishBackend;
  let announceStart;
  const started = new Promise((resolve) => { announceStart = resolve; });
  let imageSignal;
  const { port, replies, timers } = setup(async (url, { signal }) => {
    if (url === imageUrl) {
      imageSignal = signal;
      return new Response(bytes);
    }
    assert.equal(signal, imageSignal);
    return new Promise((resolve) => {
      finishBackend = resolve;
      announceStart();
    });
  });
  const outstanding = port.send(request);
  const [deadline] = timers.values();
  await started;
  assert.deepEqual([...timers.values()], [deadline]);
  deadline();
  assert.equal(imageSignal.aborted, true);
  assert.equal(timers.size, 0);
  finishBackend(Response.json(audio));
  await outstanding;
  assert.deepEqual(replies, [{
    type: "result", generation: 0, sequenceId: 0, result: { status: "error", code: "timeout" },
  }]);
});
