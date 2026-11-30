(() => {
  const { findProfile, loadedPanelUrl, portName } = globalThis.ManhwaReaders;
  const pendingMs = 10_000;
  const visibleRatio = 0.25;
  const lookahead = 2;
  const scrollKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
  let pageUrl = location.href;
  let profile = findProfile(pageUrl);
  if (!profile) return;

  const controls = document.createElement("div");
  controls.className = "manhwa-voiceover-controls";
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  const playButton = document.createElement("button");
  playButton.type = "button";
  const autoButton = document.createElement("button");
  autoButton.type = "button";
  autoButton.textContent = "Auto-scroll";
  autoButton.setAttribute("aria-pressed", "false");
  const buttons = document.createElement("div");
  buttons.className = "manhwa-voiceover-buttons";
  buttons.append(playButton, autoButton);
  controls.append(status, buttons);
  document.body.append(controls);
  const player = new globalThis.ManhwaPlayer(playButton, show, onAdvance, onPlaybackChange);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let root = null;
  let activePageId = null;
  let clickCompleted = false;
  let intersection = null;
  let panels = [];
  let generation = 0;
  let port = null;
  let suspended = false;
  let autoScroll = false;
  let scrollPanel = null;
  let smoothScroll = false;
  let interruptedPanel = null;
  let completed = new WeakSet();
  const visible = new Set();
  const pending = new Map();
  const queuedImages = new Map();

  autoButton.addEventListener("click", () => setAutoScroll(!autoScroll));

  function setAutoScroll(enabled) {
    autoScroll = enabled;
    autoButton.setAttribute("aria-pressed", String(autoScroll));
    scrollPanel = null;
    interruptedPanel = null;
    if (autoScroll) focusPanel(queuedImages.values().next().value);
    else stopScroll();
    scan();
  }

  function stopScroll() {
    if (!smoothScroll) return;
    smoothScroll = false;
    window.scrollTo({ top: window.scrollY, left: window.scrollX, behavior: "instant" });
  }

  function onPlaybackChange() {
    if (player.paused) {
      if (smoothScroll) interruptedPanel = scrollPanel;
      stopScroll();
    } else if (autoScroll) {
      focusPanel(queuedImages.values().next().value ?? interruptedPanel);
      scan();
    }
  }

  function focusPanel(image) {
    if (player.paused || !image || (image === scrollPanel && image !== interruptedPanel) ||
        !panels.includes(image)) return;
    interruptedPanel = null;
    scrollPanel = image;
    smoothScroll = !reducedMotion.matches;
    image.scrollIntoView({ block: "start", behavior: smoothScroll ? "smooth" : "instant" });
  }

  function onAdvance(lastConsumed) {
    const image = queuedImages.get(lastConsumed);
    for (const sequenceId of queuedImages.keys()) {
      if (sequenceId > lastConsumed) break;
      queuedImages.delete(sequenceId);
    }
    if (autoScroll) {
      const nextQueued = queuedImages.values().next().value;
      if (nextQueued) focusPanel(nextQueued);
      else scrollPanel = image;
    }
    scan();
  }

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
    stopScroll();
    player.reset();
    queuedImages.clear();
    scrollPanel = null;
    interruptedPanel = null;
    completed = new WeakSet();
    clickCompleted = false;
    for (const image of pending.keys()) release(image);
    show(player.paused ? "Paused" : "Waiting for a panel");
  }

  function disconnect() {
    const previous = port;
    port = null;
    previous?.disconnect();
  }

  function connectionLost(message) {
    disconnect();
    stopScroll();
    player.clear();
    queuedImages.clear();
    scrollPanel = null;
    interruptedPanel = null;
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
    return loadedPanelUrl(profile, image);
  }

  function scan() {
    if (!root) return;
    let candidates;
    if (profile.mode === "scroll") {
      const anchor = autoScroll ? panels.indexOf(scrollPanel) : -1;
      let first = anchor < 0 ? panels.findIndex((image) => visible.has(image)) : anchor;
      if (autoScroll && first >= 0 && player.idle) {
        first = panels.findIndex((image, index) => index >= first && !completed.has(image));
      }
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
    if (autoScroll && player.idle) focusPanel(candidates[0]);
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
        if (profile.mode === "scroll") queuedImages.set(sequenceId, image);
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
    scrollPanel = null;
    interruptedPanel = null;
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
    const hideAutoButton = profile?.mode !== "scroll";
    if (autoButton.hidden !== hideAutoButton) autoButton.hidden = hideAutoButton;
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
  function stopFollowing(event) {
    if (autoScroll && event.isTrusted && !event.defaultPrevented) setAutoScroll(false);
  }

  window.addEventListener("wheel", stopFollowing, { passive: true });
  window.addEventListener("touchmove", stopFollowing, { passive: true });
  window.addEventListener("keydown", (event) => {
    if (scrollKeys.has(event.key) && !event.target?.closest?.("button, input, select, textarea, [contenteditable]")) {
      stopFollowing(event);
    }
  });
  window.addEventListener("popstate", syncPage);
  window.addEventListener("hashchange", syncPage);
  window.addEventListener("pagehide", () => {
    suspended = true;
    stopScroll();
    disconnect();
    player.clear();
    queuedImages.clear();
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
