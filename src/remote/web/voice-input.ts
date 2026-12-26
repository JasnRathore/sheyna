// Both WebView2 and the Android WebView sample the mic locally. No audio is
// played back. Only a completed utterance goes to the existing STT handler.
export class SpeechGate {
  private floor = 0.004;
  private onset: number | null = null;
  private lastSpeech: number | null = null;

  sample(rms: number, ms: number): "waiting" | "speaking" | "done" | "empty" {
    const loud = rms >= Math.max(0.009, this.floor * 2.6);
    if (this.lastSpeech === null) {
      if (!loud) {
        this.floor += (rms - this.floor) * 0.08;
        this.onset = null;
      } else {
        this.onset ??= ms;
        if (ms - this.onset >= 100) this.lastSpeech = ms;
      }
      if (this.lastSpeech === null) return ms >= 10_000 ? "empty" : "waiting";
    }
    if (loud) this.lastSpeech = ms;
    return ms - this.lastSpeech >= 1500 ? "done" : "speaking";
  }
}

export type MicState = "idle" | "opening" | "listening" | "speaking";

export function micHint(state: MicState, handsFree: boolean): string {
  if (state === "opening") return "Starting microphone…";
  if (!handsFree) return "Listening… release to transcribe (up to 30 s)";
  return state === "speaking" ? "Listening… pause to finish" : "Listening… speak now";
}

export class VoiceInput {
  private active: AbortController | null = null;

  stop(discard = false): void {
    this.active?.abort(discard);
  }

  async start(auto: boolean, update: (state: MicState) => void,
    ready: (blob: Blob, seconds: number) => void, error: (message: string) => void): Promise<void> {
    if (this.active) return;
    const control = new AbortController();
    const { signal } = control;
    this.active = control;
    update("opening");
    let context: AudioContext | undefined;
    let stream: MediaStream | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let detected = false;
    let failure = "";
    const hide = () => { if (document.hidden) this.stop(true); };
    const cancel = () => this.stop(true);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", cancel);
    try {
      if (auto) {
        context = new AudioContext();
        await context.resume();
        if (signal.aborted || document.hidden) return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (signal.aborted || !(err instanceof DOMException) || err.name !== "NotReadableError") throw err;
        // Some Android routes cannot initialize WebRTC processing.
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
      }
      if (signal.aborted || document.hidden) return;
      const rec = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      const stopped = new Promise<void>((resolve, reject) => {
        rec.onstop = () => resolve();
        rec.onerror = () => reject(new Error("Voice input failed. Try again."));
      });
      if (context) {
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        context.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        const gate = new SpeechGate();
        poll = setInterval(() => {
          if (signal.aborted) return;
          analyser.getFloatTimeDomainData(samples);
          let energy = 0;
          for (const sample of samples) energy += sample * sample;
          const phase = gate.sample(Math.sqrt(energy / samples.length), performance.now() - started);
          if (phase === "speaking" && !detected) {
            detected = true;
            update("speaking");
          }
          if (phase === "empty" || phase === "done") control.abort(false);
        }, 50);
      }
      const started = performance.now();
      rec.start();
      signal.addEventListener("abort", () => {
        if (rec.state !== "inactive") rec.stop();
      }, { once: true });
      limit = setTimeout(() => control.abort(false), 30_000);
      update("listening");
      await stopped;
      if (signal.reason === true) return;
      const seconds = Math.max(0.1, (performance.now() - started) / 1000);
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      if ((auto && !detected) || !blob.size) failure = "No speech detected. Try again.";
      else ready(blob, seconds);
    } catch (err) {
      if (!signal.aborted) failure = "Microphone unavailable: " + (err instanceof Error ? err.message : String(err));
    } finally {
      clearInterval(poll);
      clearTimeout(limit);
      for (const track of stream?.getTracks() ?? []) track.stop();
      if (context) void context.close().catch(() => {});
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", cancel);
      this.active = null;
      update("idle");
      if (failure && signal.reason !== true) error(failure);
    }
  }
}
