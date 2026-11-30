import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const origin = "http://127.0.0.1:8765";
const a = `${origin}/panel-a.png`;
const b = `${origin}/panel-b.png`;
const c = `${origin}/panel-c.png`;
const placeholder = `${c}?placeholder=1`;
const result = { status: "skipped", reason: "silent" };
const audioResult = { status: "audio", mimeType: "audio/wav", audioBase64: "UklGRg==" };
const scripts = ["readers.js", "player.js", "content.js"].map((filename) =>
  readFileSync(new URL(`../${filename}`, import.meta.url), "utf8"));

function image(src, options = {}) {
  return { src, srcset: "", currentSrc: src, complete: true, naturalWidth: 640, ...options };
}

function setup({ route = "scroll.html", panels = [], href = `${origin}/${route}`, reducedMotion = false } = {}) {
  const location = { href };
  const status = { hidden: false, setAttribute() {} };
  const controls = { hidden: false, append() {} };
  const autoButton = new EventTarget();
  autoButton.setAttribute = (name, value) => { autoButton[name] = value; };
  const playButton = { addEventListener(name, handler) { this.click = handler; } };
  const buttons = { append() {} };
  const mutations = new Map();
  const intersections = [];
  const timers = new Map();
  const ports = [];
  const events = new Map();
  const readerEvents = new Map();
  const sent = [];
  const revoked = [];
  const scrollStops = [];
  let audio;
  let objectId = 0;
  let pageId = "1";
  let timerId = 0;
  const page = {
    getAttribute: (name) => name === "data-page-id" ? pageId : null,
    querySelector: () => panels[0],
  };
  const root = {
    querySelector: (selector) => selector === ".page[data-page-id]" ? page : null,
    querySelectorAll: () => panels,
    addEventListener: (name, callback) => readerEvents.set(name, callback),
    removeEventListener: (name) => readerEvents.delete(name),
  };
  const document = {
    createElement: () => elements.shift(),
    body: { append() {} },
    querySelector: (selector) => ["#reader", "#_imageList"].includes(selector) ? root : null,
  };
  const elements = [controls, status, playButton, autoButton, buttons];

  class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe(target, options) {
      this.target = target;
      mutations.set(target, this.callback);
      assert.equal(options.subtree, true);
    }
    disconnect() { mutations.delete(this.target); }
  }

  class IntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.threshold = options.threshold;
      this.observed = new Set();
      intersections.push(this);
    }
    observe(target) { this.observed.add(target); }
    unobserve(target) { this.observed.delete(target); }
    disconnect() { this.observed.clear(); }
  }

  class Audio extends EventTarget {
    constructor() { super(); audio = this; }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute() { delete this.src; }
    load() { this.ended = false; }
    end() { this.ended = true; this.dispatchEvent(new Event("ended")); }
  }

  class ReaderURL extends URL {
    static createObjectURL() { return `blob:${objectId++}`; }
    static revokeObjectURL(url) { revoked.push(url); }
  }

  const context = createContext({
    URL: ReaderURL, location, document, MutationObserver, IntersectionObserver, Audio, Blob, atob,
    window: {
      addEventListener: (name, callback) => events.set(name, callback),
      matchMedia: () => ({ matches: reducedMotion }),
      scrollTo: (options) => scrollStops.push(options),
    },
    setTimeout(callback, ms) {
      assert.equal(ms, 10_000);
      timers.set(++timerId, callback);
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    chrome: {
      runtime: {
        connect({ name }) {
          assert.equal(name, "manhwa-panels");
          const port = {
            onMessage: { addListener: (callback) => { port.receive = callback; } },
            onDisconnect: { addListener: (callback) => { port.disconnected = callback; } },
            postMessage(message) {
              if (port.workerStopped) throw new Error("Disconnected port");
              sent.push(structuredClone(message));
            },
            disconnect: () => { port.closed = true; port.disconnected(); },
          };
          ports.push(port);
          return port;
        },
      },
    },
  });

  for (const source of scripts) runInContext(source, context);

  return {
    location, status, controls, autoButton, playButton, ports, sent, timers, intersections, audio, revoked, scrollStops,
    jobs: () => sent.filter((message) => message.type === "process"),
    mutate(record = { type: "attributes" }) { mutations.get(root)?.([record]); },
    documentMutation() { mutations.get(document)(); },
    event(name, event) { events.get(name)(event); },
    load() { readerEvents.get("load")(); },
    flip(id) { pageId = id; this.mutate({ type: "attributes", attributeName: "data-page-id" }); },
    intersect(entries) {
      const observer = intersections.at(-1);
      observer.callback(entries.map(([target, intersectionRatio]) => ({
        target, intersectionRatio, isIntersecting: intersectionRatio > 0,
      })), observer);
    },
    finish(job = this.jobs().at(-1), port = ports.at(-1), outcome = result) {
      port.receive({ type: "result", generation: job.generation, sequenceId: job.sequenceId, result: outcome });
    },
  };
}

test("scroll orders visible panels by DOM position, looks ahead two and registers appended images", () => {
  const panels = [image(a), image(b), image(a)];
  const reader = setup({ panels });
  assert.equal(reader.intersections[0].threshold, 0.25);
  reader.intersect([[panels[0], 0.24]]);
  assert.equal(reader.jobs().length, 0);
  reader.intersect([[panels[1], 0.6], [panels[0], 0.25]]);
  assert.deepEqual(reader.jobs().map((job) => job.imageUrl), [a, b, a]);
  const appended = image(c);
  panels.push(appended);
  reader.mutate({ type: "childList" });
  assert.equal(reader.intersections[0].observed.has(appended), true);
  reader.finish(reader.jobs()[2]);
  reader.finish(reader.jobs()[1]);
  assert.deepEqual(reader.jobs().map((job) => [job.sequenceId, job.imageUrl]), [[0, a], [1, b], [2, a]]);
  reader.intersect([[panels[0], 0.2]]);
  assert.equal(reader.jobs().length, 3);
  reader.finish(reader.jobs()[0]);
  assert.equal(reader.jobs().at(-1).imageUrl, c);
});

test("scroll waits through lazy replacement and dispatches the loaded currentSrc", () => {
  const lazy = image(placeholder);
  const reader = setup({ panels: [lazy, image(c)] });
  reader.intersect([[lazy, 0.5]]);
  assert.equal(reader.jobs().length, 0);
  Object.assign(lazy, { srcset: "panel-b.png 1x", currentSrc: b, complete: false });
  reader.mutate({ type: "attributes", attributeName: "srcset" });
  assert.equal(reader.jobs().length, 0);
  lazy.complete = true;
  reader.load();
  assert.equal(reader.jobs()[0].imageUrl, b);
  assert.equal(reader.timers.size, 0);
  reader.finish(reader.jobs()[0]);
  reader.finish(reader.jobs()[1]);
  assert.match(reader.status.textContent, /Panel 2.*skipped \(silent\)/);
});

test("WEBTOON uses the declared panel URL when its loaded currentSrc is the transparent placeholder", () => {
  const panel = "https://webtoon-phinf.pstatic.net/panel.jpg?type=q90";
  const lazy = image("https://webtoons-static.pstatic.net/image/bg_transparency.png", {
    getAttribute: (name) => name === "data-url" ? panel : null,
  });
  const reader = setup({
    href: "https://www.webtoons.com/en/drama/example/episode-1/viewer?episode_no=1&title_no=6751",
    panels: [lazy],
  });
  assert.equal(reader.jobs().length, 0);
  reader.intersect([[lazy, 1]]);
  assert.deepEqual(reader.jobs().map((job) => job.imageUrl), [panel]);
});

test("auto-scroll follows playback and replenishes the next three positions without user scrolling", () => {
  const scrolled = [];
  const panels = [a, b, c, a, b].map((url, index) => image(url, {
    scrollIntoView: () => scrolled.push(index),
  }));
  const reader = setup({ panels });
  assert.equal(reader.autoButton["aria-pressed"], "false");
  reader.intersect([[panels[0], 1]]);
  const [first, second, third] = reader.jobs();
  const [port] = reader.ports;
  reader.finish(first, port, audioResult);
  assert.deepEqual(scrolled, []);
  reader.autoButton.dispatchEvent(new Event("click"));
  assert.equal(reader.autoButton["aria-pressed"], "true");
  assert.deepEqual(scrolled, [0]);
  reader.finish(third, port, audioResult);
  reader.finish(second);
  assert.deepEqual(scrolled, [0]);
  assert.equal(reader.jobs().length, 3);

  reader.audio.end();
  assert.deepEqual(scrolled, [0, 2]);
  assert.deepEqual(reader.jobs().map((job) => job.sequenceId), [0, 1, 2, 3, 4]);
  reader.finish(reader.jobs()[3], port, audioResult);
  reader.finish(reader.jobs()[4], port, audioResult);
  reader.audio.end();
  reader.audio.end();
  reader.audio.end();
  assert.deepEqual(scrolled, [0, 2, 3, 4]);
});

test("turning off auto-scroll leaves the remaining playback in place and click-next hides the toggle", () => {
  const scrolled = [];
  const panels = [a, b].map((url, index) => image(url, {
    scrollIntoView: () => scrolled.push(index),
  }));
  const reader = setup({ panels });
  reader.intersect([[panels[0], 1]]);
  const [port] = reader.ports;
  for (const job of reader.jobs()) reader.finish(job, port, audioResult);
  reader.autoButton.dispatchEvent(new Event("click"));
  reader.autoButton.dispatchEvent(new Event("click"));
  reader.audio.end();
  assert.deepEqual(scrolled, [0]);
  assert.equal(reader.audio.src, "blob:1");
  assert.equal(setup({ route: "click-next.html" }).autoButton.hidden, true);
});

test("enabling auto-scroll after the visible batch finishes resumes at the next unread panel", () => {
  const scrolled = [];
  const panels = [a, b, c, a].map((url, index) => image(url, {
    scrollIntoView: () => scrolled.push(index),
  }));
  const reader = setup({ panels });
  reader.intersect([[panels[0], 1]]);
  for (const job of reader.jobs()) reader.finish(job);
  assert.equal(reader.jobs().length, 3);
  reader.autoButton.dispatchEvent(new Event("click"));
  assert.deepEqual(scrolled, [3]);
  assert.equal(reader.jobs().at(-1).sequenceId, 3);
});

test("pause holds auto-scroll and manual scrolling turns following off", () => {
  const scrolled = [];
  const panels = [a, b, c].map((url, index) => image(url, {
    scrollIntoView: ({ behavior }) => scrolled.push([index, behavior]),
  }));
  const reader = setup({ panels });
  reader.intersect([[panels[0], 1]]);
  const [port] = reader.ports;
  const [first, second, third] = reader.jobs();
  reader.autoButton.dispatchEvent(new Event("click"));
  reader.playButton.click({ isTrusted: true });
  reader.finish(third, port, audioResult);
  reader.finish(second, port, audioResult);
  reader.finish(first);
  assert.deepEqual(scrolled, [[0, "smooth"]]);
  assert.equal(reader.scrollStops.length, 1);
  assert.equal(reader.audio.src, undefined);
  reader.playButton.click({ isTrusted: true });
  assert.deepEqual(scrolled, [[0, "smooth"], [1, "smooth"]]);
  reader.event("wheel", { isTrusted: true });
  assert.equal(reader.autoButton["aria-pressed"], "false");
  reader.audio.end();
  assert.equal(reader.audio.src, "blob:1");
  assert.deepEqual(scrolled, [[0, "smooth"], [1, "smooth"]]);
});

test("auto-scroll moves instantly when reduced motion is preferred", () => {
  const motions = [];
  const panel = image(a, { scrollIntoView: ({ behavior }) => motions.push(behavior) });
  const reader = setup({ panels: [panel], reducedMotion: true });
  reader.intersect([[panel, 1]]);
  reader.autoButton.dispatchEvent(new Event("click"));
  assert.deepEqual(motions, ["instant"]);
});

test("resume finishes following the same panel if pause interrupted its scrolling", () => {
  const motions = [];
  const panel = image(a, { scrollIntoView: ({ behavior }) => motions.push(behavior) });
  const reader = setup({ panels: [panel] });
  reader.intersect([[panel, 1]]);
  reader.finish(reader.jobs()[0], reader.ports[0], audioResult);
  reader.autoButton.dispatchEvent(new Event("click"));
  reader.playButton.click({ isTrusted: true });
  reader.playButton.click({ isTrusted: true });
  assert.deepEqual(motions, ["smooth", "smooth"]);
  assert.equal(reader.scrollStops.length, 1);
  assert.equal(reader.audio.src, "blob:0");
});

test("releases timed-out positions and ignores non-HTTP sources", () => {
  const failed = image("data:image/png;base64,AAAA");
  const reader = setup({ panels: [failed, image(b)] });
  reader.intersect([[failed, 1]]);
  assert.equal(reader.jobs().length, 0);
  assert.equal(reader.timers.size, 1);
  reader.timers.values().next().value();
  assert.deepEqual(reader.jobs().map((job) => job.imageUrl), [b]);
  assert.equal(reader.timers.size, 0);
  Object.assign(failed, image(c));
  reader.load();
  reader.finish();
  assert.equal(reader.jobs().length, 1);
});

test("each committed click-next flip resets once with a reused image and cancels stale jobs", () => {
  const reused = image(a);
  const reader = setup({ route: "click-next.html", panels: [reused] });
  const old = reader.jobs()[0];
  reader.mutate({ type: "childList" });
  reused.src = placeholder;
  reader.flip("2");
  assert.deepEqual(reader.sent.at(-1), { type: "cancel", generation: 0 });
  assert.equal(reader.jobs().length, 1);
  reader.finish(old);
  reader.mutate();
  reused.src = b;
  reader.mutate();
  assert.equal(reader.jobs().length, 1);
  reused.currentSrc = b;
  reader.load();
  reader.finish(old);
  assert.match(reader.status.textContent, /Generation 1.*Processing/);
  reader.finish();
  reader.flip("3");
  assert.deepEqual(reader.jobs().map(({ generation, sequenceId, imageUrl }) =>
    [generation, sequenceId, imageUrl]), [[0, 0, a], [1, 0, b], [2, 0, b]]);
  reader.finish();
  assert.match(reader.status.textContent, /Generation 2.*skipped/);
});

test("URL mutations and popstate reset SPA state without duplicate generations", () => {
  const reader = setup({ route: "click-next.html", panels: [image(a)] });
  const original = reader.ports[0];
  reader.location.href += "?chapter=2";
  reader.documentMutation();
  reader.mutate();
  assert.equal(original.closed, true);
  assert.equal(reader.jobs().at(-1).generation, 1);
  reader.location.href = `${origin}/click-next.html`;
  reader.event("popstate");
  assert.deepEqual(reader.jobs().map((job) => job.generation), [0, 1, 2]);
  reader.location.href = `${origin}/unsupported`;
  reader.documentMutation();
  assert.equal(reader.controls.hidden, true);
  assert.equal(reader.ports.at(-1).closed, true);
  assert.equal(reader.jobs().length, 3);
});

test("a page flip recovers when the worker stops before the disconnect notification", () => {
  const reused = image(a);
  const reader = setup({ route: "click-next.html", panels: [reused] });
  const original = reader.ports[0];
  original.workerStopped = true;
  Object.assign(reused, image(b));
  reader.flip("2");
  assert.equal(original.closed, true);
  assert.deepEqual(reader.jobs().map(({ generation, imageUrl }) =>
    [generation, imageUrl]), [[0, a], [1, b]]);
  reader.finish();
  assert.match(reader.status.textContent, /Generation 1.*skipped/);
});

test("pagehide clears pending image work and a cached page can start a fresh generation", () => {
  const lazy = image(placeholder);
  const panels = [image(a), lazy];
  const reader = setup({ panels });
  reader.intersect([[panels[0], 1]]);
  assert.equal(reader.timers.size, 1);
  reader.event("pagehide");
  assert.equal(reader.ports[0].closed, true);
  assert.equal(reader.timers.size, 0);
  assert.equal(reader.intersections[0].observed.size, 0);

  reader.event("pageshow", { persisted: true });
  reader.intersect([[panels[0], 1]]);
  assert.deepEqual(reader.jobs().map(({ generation, imageUrl }) =>
    [generation, imageUrl]), [[0, a], [1, a]]);
});

test("a committed flip and a disconnect each stop playback and release the active URL once", async () => {
  const reused = image(a);
  const reader = setup({ route: "click-next.html", panels: [reused] });
  const [first] = reader.jobs();
  const [port] = reader.ports;
  reader.finish(first, port, audioResult);
  await Promise.resolve();
  assert.equal(reader.audio.paused, false);

  Object.assign(reused, image(b));
  reader.flip("2");
  assert.equal(reader.audio.paused, true);
  assert.equal(reader.audio.src, undefined);
  reader.finish(first, port, audioResult);
  assert.deepEqual(reader.revoked, ["blob:0"]);

  reader.finish(reader.jobs().at(-1), port, audioResult);
  assert.equal(reader.audio.src, "blob:1");
  port.disconnected();
  assert.equal(reader.audio.paused, true);
  assert.equal(reader.audio.src, undefined);
  reader.event("pagehide");
  assert.deepEqual(reader.revoked, ["blob:0", "blob:1"]);
});
