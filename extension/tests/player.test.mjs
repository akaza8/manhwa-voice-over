import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../player.js", import.meta.url), "utf8");
const clip = (label) => ({ status: "audio", mimeType: "audio/wav", audioBase64: btoa(label) });
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const created = new Map();
  const revoked = [];
  const played = [];
  const statuses = [];
  let audio;
  let click;
  let advances = 0;
  class Audio extends EventTarget {
    constructor() {
      super();
      assert.equal(audio, undefined);
      audio = this;
    }
    play() {
      played.push(this.src);
      this.paused = false;
      return this.tryPlay?.() ?? Promise.resolve();
    }
    pause() { this.paused = true; }
    removeAttribute(name) { assert.equal(name, "src"); delete this.src; }
    load() { this.ended = false; this.error = null; }
    end() { this.ended = true; this.dispatchEvent(new Event("ended")); }
    fail() { this.error = {}; this.dispatchEvent(new Event("error")); }
  }
  const context = createContext({
    Audio, Blob, atob,
    URL: {
      createObjectURL(blob) {
        const url = `blob:${created.size}`;
        created.set(url, blob);
        return url;
      },
      revokeObjectURL: (url) => revoked.push(url),
    },
  });
  runInContext(source, context);
  const button = {
    addEventListener(name, handler) { assert.equal(name, "click"); click = handler; },
  };
  const player = new context.ManhwaPlayer(button, (status) => statuses.push(status), () => advances++);
  return {
    player, button, audio, created, played, revoked, statuses,
    click: (isTrusted) => click({ isTrusted }),
    advances: () => advances,
    playback: () => Promise.all(played.map((url) => created.get(url).text())),
  };
}

test("buffers results 2, 0, 1 and plays 0, 1, 2 with the playing position counted", async () => {
  const { player, created, audio, revoked, playback } = setup();
  assert.deepEqual([player.enqueue(), player.enqueue(), player.enqueue(), player.enqueue()], [0, 1, 2, undefined]);
  player.receive(2, clip("2"));
  assert.equal(created.size, 0);
  player.receive(0, clip("0"));
  player.receive(1, clip("1"));
  assert.equal(created.size, 1);
  assert.equal(player.hasRoom, false);
  assert.deepEqual(await playback(), ["0"]);
  audio.end();
  assert.equal(player.enqueue(), 3);
  assert.deepEqual(await playback(), ["0", "1"]);
  audio.end();
  audio.end();
  assert.deepEqual(await playback(), ["0", "1", "2"]);
  player.clear();
  assert.deepEqual(revoked, [...created.keys()]);
});

test("a stalled first position blocks skips, errors and ready clips until it times out", async () => {
  const { player, audio, created, revoked, advances, statuses, playback } = setup();
  player.enqueue();
  player.enqueue();
  player.enqueue();
  player.receive(2, clip("ready"));
  player.receive(1, { status: "skipped", reason: "silent" });
  assert.equal(player.hasRoom, false);
  assert.equal(advances(), 0);
  assert.equal(created.size, 0);

  player.receive(0, { status: "error", code: "timeout" });
  assert.ok(statuses.includes("Panel 1 · error (timeout)"));
  assert.ok(statuses.includes("Panel 2 · skipped (silent)"));
  assert.deepEqual(await playback(), ["ready"]);
  const next = player.enqueue();
  player.receive(next, { status: "error", code: "backend_unreachable" });
  audio.fail();
  assert.ok(statuses.includes("Panel 3 · Media error"));
  assert.equal(statuses.at(-1), "Panel 4 · error (backend_unreachable)");
  assert.equal(advances(), 2);
  assert.deepEqual(revoked, [...created.keys()]);
});

test("retries the same URL synchronously from a trusted click after autoplay is blocked", async () => {
  const { player, audio, click, button, created, revoked, played, statuses } = setup();
  audio.tryPlay = () => Promise.reject({ name: "NotAllowedError" });
  player.receive(player.enqueue(), clip("blocked"));
  player.receive(player.enqueue(), clip("next"));
  await tick();
  assert.equal(button.textContent, "Play / Resume");
  assert.equal(created.size, 1);
  assert.deepEqual(revoked, []);
  click(false);
  assert.equal(played.length, 1);
  audio.tryPlay = () => Promise.resolve();
  click(true);
  assert.deepEqual(played, ["blob:0", "blob:0"]);
  await tick();
  assert.equal(button.textContent, "Pause");
  assert.equal(statuses.at(-1), "Panel 1 · Playing");
  audio.end();
  audio.end();
  assert.deepEqual(played, ["blob:0", "blob:0", "blob:1"]);
  assert.deepEqual(revoked, [...created.keys()]);
});

test("reset during playback releases only the active URL and ignores an obsolete play rejection", async () => {
  const { player, audio, button, created, revoked, playback } = setup();
  let rejectOld;
  audio.tryPlay = () => new Promise((resolve, reject) => { rejectOld = reject; });
  player.receive(player.enqueue(), clip("old"));
  player.receive(player.enqueue(), clip("old buffered"));
  player.reset();
  assert.equal(audio.paused, true);
  assert.equal(audio.src, undefined);
  assert.equal(created.size, 1);
  assert.deepEqual(revoked, ["blob:0"]);

  audio.tryPlay = () => Promise.resolve();
  const next = player.enqueue();
  assert.equal(next, 0);
  player.receive(next, clip("new"));
  rejectOld({ name: "NotAllowedError" });
  await tick();
  assert.equal(button.textContent, "Pause");
  assert.deepEqual(await playback(), ["old", "new"]);
  player.clear();
  player.clear();
  assert.deepEqual(revoked, [...created.keys()]);
});

test("pausing keeps the active audio position and a delayed play rejection cannot end the clip", async () => {
  const { player, audio, click, played, revoked, button, statuses } = setup();
  let rejectFirst;
  audio.tryPlay = () => new Promise((resolve, reject) => { rejectFirst = reject; });
  player.receive(player.enqueue(), clip("first"));
  player.receive(player.enqueue(), clip("second"));
  audio.currentTime = 1.5;
  click(true);
  assert.equal(button.textContent, "Play / Resume");
  assert.equal(audio.paused, true);
  assert.equal(audio.currentTime, 1.5);
  assert.deepEqual(revoked, []);

  audio.tryPlay = () => Promise.resolve();
  click(true);
  rejectFirst({ name: "AbortError" });
  await tick();
  assert.equal(statuses.at(-1), "Panel 1 · Playing");
  assert.equal(audio.currentTime, 1.5);
  assert.deepEqual(played, ["blob:0", "blob:0"]);
  audio.end();
  assert.deepEqual(played, ["blob:0", "blob:0", "blob:1"]);
});

test("pausing while processing holds terminal results and does not create URLs until resumed", () => {
  const { player, click, advances, played, created } = setup();
  const first = player.enqueue();
  const second = player.enqueue();
  click(true);
  player.receive(first, { status: "skipped", reason: "silent" });
  player.receive(second, clip("second"));
  assert.equal(advances(), 0);
  assert.equal(created.size, 0);
  click(true);
  assert.equal(advances(), 1);
  assert.deepEqual(played, ["blob:0"]);
});
