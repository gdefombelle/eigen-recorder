// NativeAudioRecorder — wraps EigenAudioPlugin (Capacitor) with the same interface
// as the web AudioRecorder, so recorderStore.ts routes transparently.
//
// Swift stores finalized files on disk. A small notification triggers the
// IndexedDB import, and the final pass also covers a suspended WebView.

import { t } from '$lib/i18n';
import { EigenAudio } from '$lib/plugins/eigenAudio';
import { importNativeChunks } from './nativeChunks';
import type { AudioChunkMetadata } from './types';

export class NativeAudioRecorder {
  mimeType = 'audio/mp4';
  failedIndexes: number[] = [];
  writeFailed = false;

  onStored?: (chunk: AudioChunkMetadata) => void;
  onChunk?: (blob: Blob, chunkIndex: number, startMs: number, endMs: number) => void;
  onError?: (err: Error) => void;
  onStop?:  () => void;
  /** A system interruption or a capture failure paused recording. */
  onInterrupted?: () => void;
  /** The interruption ended and the plugin resumed capture on its own. */
  onAutoResumed?: () => void;
  /** The interruption ended but capture is still paused — the user must tap Resume. */
  onInterruptionEnded?: () => void;

  private _sessionId?: string;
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
    this._sessionId = sessionId;
    this._elapsed = 0;
    this.failedIndexes = [];
    this.writeFailed = false;
    try {
      this._listeners.push(await EigenAudio.addListener('chunkSaved', event => {
        if (event.sessionId !== sessionId || this._sessionId !== sessionId) return;
        // A transient read/write failure must not stop the microphone. The full
        // manifest is retried at stop, where any remaining failures are reported.
        void importNativeChunks(sessionId, { index: event.index, onStored: this.onStored }).catch(() => {});
      }));
      this._listeners.push(await EigenAudio.addListener('recordingInterrupted', event => {
        if (event?.elapsedMs !== undefined) this._elapsed = event.elapsedMs;
        this.onInterrupted?.();
      }));
      this._listeners.push(await EigenAudio.addListener('recordingResumed', () => this.onAutoResumed?.()));
      this._listeners.push(await EigenAudio.addListener('recordingInterruptionEnded', () => this.onInterruptionEnded?.()));

      await EigenAudio.startRecording({
        sessionId,
        chunkDurationMs: timesliceMs,
        // Voice Processing I/O is a single-voice path, incompatible with stereo.
        stereo: !voiceProcessing,
        sampleRate: 48000,
        voiceProcessing,
      });
      this._startPolling();
    } catch (error) {
      this._sessionId = undefined;
      await this._removeListeners();
      throw error;
    }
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

  async stop(): Promise<void> {
    const id = this._sessionId;
    this._sessionId = undefined;
    this._stopPolling();
    await this._removeListeners();

    try {
      const result = await EigenAudio.stopRecording();
      this._elapsed = result.durationMs;
      this.writeFailed = !!result.writeFailed;
    } catch {
      // The bridge may fail after saving files. Still import the readable ones.
      this.writeFailed = true;
    }

    if (id) {
      try {
        const { failed, endMs } = await importNativeChunks(id, { onStored: this.onStored });
        // The manifest reports disk write failures separately from unreadable files.
        if (failed.includes(-1)) this.writeFailed = true;
        this.failedIndexes = failed.filter(index => index >= 0);
        if (endMs > 0) this._elapsed = endMs;
        else if (this._elapsed > 0) this.writeFailed = true;
      } catch {
        this.writeFailed = true;
      }
    }
    if (this.writeFailed || this.failedIndexes.length) this.onError?.(new Error(t().recorder.audioWriteFailed));
    this.onStop?.();
  }

  release(): void {
    this._sessionId = undefined;
    this._stopPolling();
    void this._removeListeners();
  }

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
      const poll = this._poll;
      try {
        const [elRes, lvlRes] = await Promise.all([
          EigenAudio.getElapsedMs(),
          EigenAudio.getMicLevel(),
        ]);
        if (this._poll !== poll) return;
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
