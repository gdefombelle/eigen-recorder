// NativeAudioRecorder — wraps EigenAudioPlugin (Capacitor) with the same interface
// as the web AudioRecorder, so recorderStore.ts routes transparently.
//
// Key differences vs web:
//   • Chunks arrive as file:// URIs after stopRecording() (not during via ondataavailable)
//   • Levels and elapsed are polled async; synchronous getters return last cached value
//   • Stereo is real (two physical mics via AVAudioEngine polar patterns)

import { EigenAudio } from '$lib/plugins/eigenAudio';
import type { EigenAudioChunk } from '$lib/plugins/eigenAudio';

export class NativeAudioRecorder {
  mimeType = 'audio/x-caf';

  onChunk?: (blob: Blob, chunkIndex: number, startMs: number, endMs: number) => void;
  onError?: (err: Error) => void;
  onStop?:  () => void;
  /** A system interruption (call, Siri, another app, OS reclaim) paused capture with no app action. */
  onInterrupted?: () => void;
  /** The interruption ended and the plugin resumed capture on its own. */
  onAutoResumed?: () => void;
  /** The interruption ended but capture is still paused — the user must tap Resume. */
  onInterruptionEnded?: () => void;

  private _levelL   = 0;
  private _levelR   = 0;
  private _elapsed  = 0;
  private _poll: ReturnType<typeof setInterval> | null = null;
  private _listeners: Array<{ remove: () => Promise<void> }> = [];

  // ── Permission ──────────────────────────────────────────────

  async requestPermission(): Promise<'granted' | 'denied'> {
    try {
      const { granted } = await EigenAudio.requestPermission();
      return granted ? 'granted' : 'denied';
    } catch {
      return 'denied';
    }
  }

  // ── Start ───────────────────────────────────────────────────

  async start(sessionId: string, timesliceMs = 5000, voiceProcessing = false): Promise<void> {
    await EigenAudio.startRecording({
      sessionId,
      chunkDurationMs: timesliceMs,
      // Voice Processing I/O is a single-voice path — stereo capture doesn't
      // apply together with it (see EigenAudioPlugin.swift's startRecording).
      stereo:          !voiceProcessing,
      sampleRate:      48000,
      voiceProcessing,
    });
    this._startPolling();
    this._listeners = await Promise.all([
      EigenAudio.addListener('recordingInterrupted',      () => this.onInterrupted?.()),
      EigenAudio.addListener('recordingResumed',           () => this.onAutoResumed?.()),
      EigenAudio.addListener('recordingInterruptionEnded', () => this.onInterruptionEnded?.()),
    ]);
  }

  // ── Pause / Resume ──────────────────────────────────────────

  // Both throw on failure — callers must not assume success just because the
  // call was made. resumeRecording() used to resolve even when the native
  // AVAudioRecorder silently declined to restart (e.g. after iOS tore down
  // the audio session during an interruption), leaving the UI showing
  // "recording" with the mic doing nothing.
  async pause():  Promise<void> { await EigenAudio.pauseRecording(); }
  async resume(): Promise<void> { await EigenAudio.resumeRecording(); }

  // ── Stop ────────────────────────────────────────────────────
  // Fetches each .caf chunk file as a Blob and fires onChunk callbacks
  // so the rest of the app (IndexedDB, share, upload) works identically to web.

  async stop(): Promise<void> {
    this._stopPolling();
    await this._removeListeners();

    let result: { chunks: EigenAudioChunk[]; durationMs: number };
    try {
      result = await EigenAudio.stopRecording();
    } catch (err) {
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
      this.onStop?.();
      return;
    }

    // Use the end of the actual capture, not the last UI polling tick.
    this._elapsed = result.chunks.at(-1)?.endMs ?? result.durationMs;

    // Build Blob from base64 data returned by Swift plugin.
    // fetch('file://') is blocked in WKWebView — base64 in the response avoids this.
    for (const chunk of result.chunks) {
      try {
        const raw = chunk as EigenAudioChunk & { base64?: string };
        if (!raw.base64) throw new Error(`No base64 data for chunk ${chunk.index}`);
        const bytes = Uint8Array.from(atob(raw.base64), (c) => c.charCodeAt(0));
        const blob  = new Blob([bytes], { type: chunk.mimeType });
        this.mimeType = chunk.mimeType;
        this.onChunk?.(blob, chunk.index, chunk.startMs, chunk.endMs);
      } catch (err) {
        this.onError?.(new Error(`Chunk ${chunk.index} decode failed: ${err}`));
      }
    }

    this.onStop?.();
  }

  release(): void { this._stopPolling(); void this._removeListeners(); }

  // ── Synchronous getters (backed by async polling) ───────────

  getMicLevels(): [number, number] { return [this._levelL, this._levelR]; }
  getMicLevel():  number           { return Math.max(this._levelL, this._levelR); }
  getElapsedMs(): number           { return this._elapsed; }

  /**
   * Reads the native clock NOW (pauses excluded, same clock as the chunk
   * timestamps), bypassing the 80 ms JS poll. That poll is a setInterval: while
   * a native view such as the camera is presented the WebView can throttle or
   * freeze it, so the cached value may be stale by the length of the capture.
   */
  async refreshElapsedMs(): Promise<number> {
    try {
      const { value } = await EigenAudio.getElapsedMs();
      this._elapsed = value;
    } catch { /* plugin unavailable — fall back to the last polled value */ }
    return this._elapsed;
  }

  get state(): string {
    return this._poll ? 'recording' : 'inactive';
  }

  // ── Private ─────────────────────────────────────────────────

  private _startPolling() {
    this._stopPolling();
    this._poll = setInterval(async () => {
      try {
        const [elRes, lvlRes] = await Promise.all([
          EigenAudio.getElapsedMs(),
          EigenAudio.getMicLevel(),
        ]);
        this._elapsed = elRes.value;
        this._levelL  = (lvlRes as { left?: number; right?: number; value: number }).left  ?? lvlRes.value;
        this._levelR  = (lvlRes as { left?: number; right?: number; value: number }).right ?? lvlRes.value;
      } catch { /* plugin paused or stopped */ }
    }, 80);
  }

  private _stopPolling() {
    if (this._poll) clearInterval(this._poll);
    this._poll = null;
  }

  private async _removeListeners() {
    const listeners = this._listeners;
    this._listeners = [];
    await Promise.allSettled(listeners.map((l) => l.remove()));
  }
}
