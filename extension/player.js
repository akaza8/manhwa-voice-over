(() => {
  const windowSize = 3;

  class OrderedPlayer {
    #audio = new Audio();
    #positions = new Map();
    #nextSequenceId = 0;
    #clip = null;
    #paused = false;
    #blocked = false;
    #playAttempt = 0;

    constructor(button, show, onAdvance, onPlaybackChange = () => {}) {
      this.button = button;
      this.show = show;
      this.onAdvance = onAdvance;
      this.onPlaybackChange = onPlaybackChange;
      this.#updateButton();
      button.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        if (this.paused) {
          this.#paused = this.#blocked = false;
          this.#updateButton();
          if (this.#clip) this.#play(this.#clip);
          else if (this.idle) this.show("Waiting for a panel");
          else this.#drain();
        } else {
          this.#paused = true;
          this.#playAttempt++;
          this.#audio.pause();
          this.#updateButton();
          this.#showPaused();
        }
        this.onPlaybackChange();
      });
      this.#audio.addEventListener("ended", () => {
        if (this.#clip && this.#audio.ended) this.#finishClip("Finished");
      });
      this.#audio.addEventListener("error", () => {
        if (this.#clip && this.#audio.error) this.#finishClip("Media error");
      });
    }

    get hasRoom() {
      return this.#positions.size < windowSize;
    }

    get idle() {
      return this.#positions.size === 0;
    }

    get paused() {
      return this.#paused || this.#blocked;
    }

    enqueue() {
      if (!this.hasRoom) return undefined;
      const sequenceId = this.#nextSequenceId++;
      this.#positions.set(sequenceId, null);
      if (this.#positions.size === 1) this.#showPanel(sequenceId, this.#paused ? "Paused" : "Processing");
      return sequenceId;
    }

    receive(sequenceId, result) {
      if (this.#positions.get(sequenceId) !== null) return;
      this.#positions.set(sequenceId, result);
      this.#drain();
    }

    clear() {
      this.#positions.clear();
      this.#releaseClip();
    }

    reset() {
      this.clear();
      this.#nextSequenceId = 0;
    }

    #showPanel(sequenceId, message) {
      this.show(`Panel ${sequenceId + 1} · ${message}`);
    }

    #showPaused() {
      const sequenceId = this.#positions.keys().next().value;
      if (sequenceId === undefined) this.show("Paused");
      else this.#showPanel(sequenceId, "Paused");
    }

    #updateButton() {
      const label = this.paused ? "Play / Resume" : "Pause";
      if (this.button.textContent !== label) this.button.textContent = label;
    }

    #drain(lastConsumed) {
      if (this.#paused) this.#showPaused();
      while (!this.paused && !this.#clip && this.#positions.size) {
        const [sequenceId, result] = this.#positions.entries().next().value;
        if (!result) {
          this.#showPanel(sequenceId, "Processing");
          break;
        }
        if (result.status === "audio") {
          try {
            const bytes = Uint8Array.from(atob(result.audioBase64), (byte) => byte.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }));
            this.#clip = { sequenceId, url };
            this.#positions.set(sequenceId, undefined);
            this.#audio.src = url;
            this.#play(this.#clip);
            break;
          } catch {
            this.#releaseClip();
            this.#showPanel(sequenceId, "Media error");
          }
        } else {
          this.#showPanel(sequenceId, `${result.status} (${result.reason ?? result.code})`);
        }
        this.#positions.delete(sequenceId);
        lastConsumed = sequenceId;
      }
      if (lastConsumed !== undefined) this.onAdvance(lastConsumed);
    }

    async #play(clip) {
      const attempt = ++this.#playAttempt;
      try {
        await this.#audio.play();
        if (this.#clip === clip && attempt === this.#playAttempt) this.#showPanel(clip.sequenceId, "Playing");
      } catch (error) {
        if (this.#clip !== clip || attempt !== this.#playAttempt) return;
        if (error?.name === "NotAllowedError") {
          this.#blocked = true;
          this.#showPanel(clip.sequenceId, "Waiting for playback permission");
          this.#updateButton();
          this.onPlaybackChange();
        } else {
          this.#finishClip("Media error");
        }
      }
    }

    #finishClip(message) {
      const { sequenceId } = this.#clip;
      this.#releaseClip();
      this.#positions.delete(sequenceId);
      this.#showPanel(sequenceId, message);
      this.#drain(sequenceId);
    }

    #releaseClip() {
      if (!this.#clip) return;
      const { url } = this.#clip;
      this.#clip = null;
      this.#blocked = false;
      this.#updateButton();
      this.#audio.pause();
      this.#audio.removeAttribute("src");
      this.#audio.load();
      URL.revokeObjectURL(url);
    }
  }

  globalThis.ManhwaPlayer = OrderedPlayer;
})();
