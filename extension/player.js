(() => {
  const windowSize = 3;

  class OrderedPlayer {
    #audio = new Audio();
    #positions = new Map();
    #nextSequenceId = 0;
    #clip = null;

    constructor(button, show, onAdvance) {
      this.button = button;
      this.show = show;
      this.onAdvance = onAdvance;
      button.addEventListener("click", (event) => {
        if (event.isTrusted && this.#clip?.blocked) this.#play(this.#clip);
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

    enqueue() {
      if (!this.hasRoom) return undefined;
      const sequenceId = this.#nextSequenceId++;
      this.#positions.set(sequenceId, null);
      if (this.#positions.size === 1) this.#showPanel(sequenceId, "Processing");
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

    #drain(advanced = false) {
      while (!this.#clip && this.#positions.size) {
        const [sequenceId, result] = this.#positions.entries().next().value;
        if (!result) {
          this.#showPanel(sequenceId, "Processing");
          break;
        }
        if (result.status === "audio") {
          try {
            const bytes = Uint8Array.from(atob(result.audioBase64), (byte) => byte.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }));
            this.#clip = { sequenceId, url, blocked: false };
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
        advanced = true;
      }
      if (advanced) this.onAdvance();
    }

    async #play(clip) {
      clip.blocked = false;
      this.button.hidden = true;
      try {
        await this.#audio.play();
        if (this.#clip === clip) this.#showPanel(clip.sequenceId, "Playing");
      } catch (error) {
        if (this.#clip !== clip) return;
        if (error?.name === "NotAllowedError") {
          clip.blocked = true;
          this.#showPanel(clip.sequenceId, "Waiting for playback permission");
          this.button.hidden = false;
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
      this.#drain(true);
    }

    #releaseClip() {
      if (!this.#clip) return;
      const { url } = this.#clip;
      this.#clip = null;
      this.button.hidden = true;
      this.#audio.pause();
      this.#audio.removeAttribute("src");
      this.#audio.load();
      URL.revokeObjectURL(url);
    }
  }

  globalThis.ManhwaPlayer = OrderedPlayer;
})();
