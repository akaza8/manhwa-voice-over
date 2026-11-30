(() => {
  const { findProfile, panelUrl, portName } = globalThis.ManhwaReaders;
  const pendingMs = 10_000;
  const visibleRatio = 0.25;
  const lookahead = 2;
  let pageUrl = location.href;
  let profile = findProfile(pageUrl);
  if (!profile) return;

  const controls = document.createElement("div");
  controls.className = "manhwa-voiceover-controls";
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  const playButton = document.createElement("button");
  playButton.type = "button";
  playButton.textContent = "Play / Resume";
  playButton.hidden = true;
  controls.append(status, playButton);
  document.body.append(controls);
  const player = new globalThis.ManhwaPlayer(playButton, show, scan);

  let root = null;
  let activePageId = null;
  let clickCompleted = false;
  let intersection = null;
  let panels = [];
  let generation = 0;
  let port = null;
  let suspended = false;
  let completed = new WeakSet();
  const visible = new Set();
  const pending = new Map();

  function show(message) {
    const next = `Manhwa Voice-Over · Generation ${generation} · ${message}`;
    if (status.textContent !== next) status.textContent = next;
  }

  function release(image) {
    clearTimeout(pending.get(image));
    pending.delete(image);
  }

  function reset() {
    if (port) {
      try {
        port.postMessage({ type: "cancel", generation });
      } catch {
        // The worker can stop before its disconnect event reaches this script.
        disconnect();
      }
    }
    generation++;
    player.reset();
    completed = new WeakSet();
    clickCompleted = false;
    for (const image of pending.keys()) release(image);
    show("Waiting for a panel");
  }

  function disconnect() {
    const previous = port;
    port = null;
    previous?.disconnect();
  }

  function connectionLost(message) {
    disconnect();
    player.clear();
    for (const image of pending.keys()) release(image);
    show(message);
  }

  function connect() {
    const connection = chrome.runtime.connect({ name: portName });
    connection.onMessage.addListener((message) => {
      syncPage();
      if (connection !== port || message?.type !== "result" || message.generation !== generation) return;
      player.receive(message.sequenceId, message.result);
    });
    connection.onDisconnect.addListener(() => {
      // Reading lastError inside this callback consumes Chrome's optional diagnostic.
      const error = chrome.runtime.lastError;
      if (connection !== port) return;
      port = null;
      connectionLost(error ? "Worker connection failed" : "Worker disconnected");
    });
    return connection;
  }

  function readyUrl(image) {
    if (!image.complete || image.naturalWidth <= 0) return null;
    // A replaced plain src can briefly leave currentSrc on the previous image.
    if (!image.srcset && image.parentElement?.localName !== "picture" &&
        image.currentSrc !== image.src) return null;
    return panelUrl(profile, image.currentSrc);
  }

  function scan() {
    if (!root) return;
    let candidates;
    if (profile.mode === "scroll") {
      const first = panels.findIndex((image) => visible.has(image));
      candidates = first < 0 ? [] : panels.slice(first, first + lookahead + 1);
    } else {
      const page = root.querySelector(profile.activePageSelector);
      const identity = page?.getAttribute(profile.pageIdentityAttribute);
      if (!identity) {
        for (const image of pending.keys()) release(image);
        return;
      }
      if (activePageId !== null && identity !== activePageId) reset();
      activePageId = identity;
      const image = page.querySelector(profile.imageSelector);
      candidates = image && !clickCompleted ? [image] : [];
    }

    candidates = candidates.filter((image) => !completed.has(image));
    for (const image of pending.keys()) {
      if (!candidates.includes(image)) release(image);
    }
    for (const image of candidates) {
      if (readyUrl(image)) {
        release(image);
        continue;
      }
      if (pending.has(image)) continue;
      pending.set(image, setTimeout(() => {
        release(image);
        if (!readyUrl(image)) {
          complete(image);
          if (player.idle) show("Panel timed out waiting for an image");
        }
        scan();
      }, pendingMs));
    }
    for (const image of candidates) {
      if (!player.hasRoom) break;
      const imageUrl = readyUrl(image);
      if (!imageUrl) break;
      try {
        port ??= connect();
        const sequenceId = player.enqueue();
        complete(image);
        port.postMessage({ type: "process", generation, sequenceId, imageUrl });
      } catch {
        connectionLost("Worker connection failed");
        break;
      }
    }
  }

  function complete(image) {
    if (profile.mode === "scroll") completed.add(image);
    else clickCompleted = true;
  }

  function registerPanels() {
    if (!intersection) return;
    const next = Array.from(root.querySelectorAll(profile.imageSelector));
    const registered = new Set(panels);
    const current = new Set(next);
    for (const image of registered) {
      if (current.has(image)) continue;
      intersection.unobserve(image);
      visible.delete(image);
    }
    for (const image of current) {
      if (!registered.has(image)) intersection.observe(image);
    }
    panels = next;
  }

  function onImageEvent() {
    syncPage();
    scan();
  }

  const readerObserver = new MutationObserver((records) => {
    if (syncPage()) return;
    if (records.some((record) => record.type === "childList" || record.attributeName === "class")) {
      registerPanels();
    }
    scan();
  });

  function bindReader(nextRoot) {
    intersection?.disconnect();
    intersection = null;
    panels = [];
    visible.clear();
    readerObserver.disconnect();
    root?.removeEventListener("load", onImageEvent, true);
    root?.removeEventListener("error", onImageEvent, true);
    root = nextRoot;
    if (!root) {
      for (const image of pending.keys()) release(image);
      return;
    }

    root.addEventListener("load", onImageEvent, true);
    root.addEventListener("error", onImageEvent, true);
    readerObserver.observe(root, { subtree: true, childList: true, attributes: true });
    if (profile.mode === "scroll") {
      intersection = new IntersectionObserver((entries, observer) => {
        if (syncPage() || observer !== intersection) return;
        for (const entry of entries) {
          if (!panels.includes(entry.target)) continue;
          if (entry.isIntersecting && entry.intersectionRatio >= visibleRatio) {
            visible.add(entry.target);
          } else {
            visible.delete(entry.target);
          }
        }
        scan();
      }, { threshold: visibleRatio });
      registerPanels();
    }
    scan();
  }

  function syncPage() {
    if (suspended) return true;
    const urlChanged = location.href !== pageUrl;
    if (urlChanged) {
      reset();
      disconnect();
      pageUrl = location.href;
      profile = findProfile(pageUrl);
      activePageId = null;
    }
    if (controls.hidden !== !profile) controls.hidden = !profile;
    const nextRoot = profile ? document.querySelector(profile.rootSelector) : null;
    if (urlChanged || nextRoot !== root) {
      bindReader(nextRoot);
      return true;
    }
    return false;
  }

  const documentObserver = new MutationObserver(syncPage);
  function observeDocument() {
    documentObserver.observe(document, { subtree: true, childList: true, attributes: true });
  }

  observeDocument();
  window.addEventListener("popstate", syncPage);
  window.addEventListener("hashchange", syncPage);
  window.addEventListener("pagehide", () => {
    suspended = true;
    disconnect();
    player.clear();
    bindReader(null);
    documentObserver.disconnect();
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    suspended = false;
    if (pageUrl === location.href) {
      reset();
      activePageId = null;
    }
    observeDocument();
    syncPage();
  });
  show("Waiting for a panel");
  syncPage();
})();
