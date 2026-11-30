importScripts("readers.js");

(() => {
  const { findProfile, panelUrl, portName } = globalThis.ManhwaReaders;
  const backendUrl = "http://127.0.0.1:8000/process-panel";
  const maxImageBytes = 8 * 1024 * 1024;
  const maxInFlight = 3;
  const deadlineMs = 30_000;
  const readersByTab = new Map();
  let webtoonImageRule;
  const backendErrors = new Set([
    "invalid_upload", "too_large", "unsupported_image", "origin_denied",
    "busy", "vision_unavailable", "tts_unavailable",
  ]);

  function hasFields(value, fields) {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === fields.length &&
      fields.every((field) => Object.hasOwn(value, field));
  }

  function isCounter(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  function validResult(result, ok) {
    if (result?.status === "audio") {
      const audio = result.audioBase64;
      return ok && hasFields(result, ["status", "mimeType", "audioBase64"]) &&
        result.mimeType === "audio/wav" && typeof audio === "string" &&
        audio.length > 0 && audio.length <= 5_600_000 && audio.length % 4 === 0 &&
        !/[^A-Za-z0-9+/=]/.test(audio) && /^[A-Za-z0-9+/]+={0,2}$/.test(audio);
    }
    if (result?.status === "skipped") {
      return ok && hasFields(result, ["status", "reason"]) &&
        ["silent", "safety_refusal"].includes(result.reason);
    }
    return !ok && hasFields(result, ["status", "code"]) &&
      result.status === "error" && backendErrors.has(result.code);
  }

  async function readImage(response) {
    if (!response.ok || !response.body ||
        Number(response.headers.get("Content-Length")) > maxImageBytes) {
      if (response.body) await response.body.cancel();
      throw new Error("Image response rejected");
    }

    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxImageBytes) {
          await reader.cancel();
          throw new Error("Image exceeds the byte limit");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (size === 0) throw new Error("Empty image");
    return new Blob(chunks);
  }

  function enableWebtoonImageRule(profile) {
    const id = 1;
    webtoonImageRule ??= chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        action: {
          type: "modifyHeaders",
          requestHeaders: [{ header: "referer", operation: "set", value: profile.imageReferrer }],
        },
        condition: {
          urlFilter: `|${profile.imageOrigins[0]}/`,
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: ["xmlhttprequest"],
          requestMethods: ["get"],
        },
      }],
    }).catch((error) => {
      webtoonImageRule = undefined;
      throw error;
    });
    return webtoonImageRule;
  }

  async function processPanel(profile, imageUrl, signal) {
    const options = { credentials: "omit", redirect: "error", signal };
    let image;
    try {
      if (profile.imageReferrer) {
        await enableWebtoonImageRule(profile);
        signal.throwIfAborted();
      }
      image = await readImage(await fetch(imageUrl, options));
      signal.throwIfAborted();
    } catch {
      return { status: "error", code: "image_fetch_failed" };
    }

    try {
      const body = new FormData();
      body.append("image", image, "panel");
      const response = await fetch(backendUrl, { ...options, method: "POST", body });
      const result = await response.json();
      if (validResult(result, response.ok)) return result;
    } catch {
      // Connection and JSON failures share the same terminal result.
    }
    return { status: "error", code: "backend_unreachable" };
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== portName) return;
    const sender = port.sender;
    const profile = findProfile(sender?.url);
    if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 ||
        !isCounter(sender.tab?.id) || !profile ||
        (sender.tab.url && findProfile(sender.tab.url) !== profile)) {
      port.disconnect();
      return;
    }

    const tabId = sender.tab.id;
    const previous = readersByTab.get(tabId);
    previous?.close();
    previous?.port.disconnect();

    const active = new Map();
    let cancelledThrough = -1;

    function release(key, job) {
      if (active.get(key) !== job) return false;
      active.delete(key);
      clearTimeout(job.timer);
      return true;
    }

    function abort(key, job) {
      if (!release(key, job)) return false;
      job.controller.abort();
      return true;
    }

    function close() {
      if (readersByTab.get(tabId) !== reader) return;
      readersByTab.delete(tabId);
      for (const [key, job] of active) abort(key, job);
    }

    const reader = { port, close };
    readersByTab.set(tabId, reader);
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(async (message) => {
      if (readersByTab.get(tabId) !== reader || !isCounter(message?.generation)) return;
      const { generation, sequenceId } = message;
      if (message.type === "cancel" && hasFields(message, ["type", "generation"])) {
        cancelledThrough = Math.max(cancelledThrough, generation);
        for (const [key, job] of active) {
          if (job.generation <= cancelledThrough) abort(key, job);
        }
        return;
      }
      if (message.type !== "process" || !isCounter(sequenceId) ||
          !hasFields(message, ["type", "generation", "sequenceId", "imageUrl"]) ||
          generation <= cancelledThrough) return;

      const reply = (result) => {
        try {
          port.postMessage({ type: "result", generation, sequenceId, result });
        } catch {
          close();
        }
      };
      const key = `${generation}:${sequenceId}`;
      if (active.has(key)) return;
      if (active.size >= maxInFlight) {
        reply({ status: "error", code: "busy" });
        return;
      }

      const imageUrl = panelUrl(profile, message.imageUrl);
      if (!imageUrl) {
        reply({ status: "error", code: "image_fetch_failed" });
        return;
      }

      const job = { generation, controller: new AbortController() };
      job.timer = setTimeout(() => {
        if (abort(key, job)) reply({ status: "error", code: "timeout" });
      }, deadlineMs);
      active.set(key, job);
      const result = await processPanel(profile, imageUrl, job.controller.signal);
      if (release(key, job)) reply(result);
    });
  });
})();
