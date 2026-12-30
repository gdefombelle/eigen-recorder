// EigenAudio — TypeScript bridge to EigenAudioPlugin (Capacitor native).
// Used only when isNative() = true. The web AudioRecorder.ts handles the PWA path.

import { registerPlugin } from '@capacitor/core';

// ── Plugin contract (mirrors EigenAudioPlugin.swift) ──────────────────────

export interface EigenAudioChunk {
  path?:     string;   // legacy file:// URI in iOS sandbox
  index:     number;
  startMs:   number;
  endMs:     number;
  sizeBytes: number;
  mimeType:  'audio/x-caf' | 'audio/mp4';
  isStereo:  boolean;
}

export interface EigenAudioStartOptions {
  sessionId:       string;
  chunkDurationMs: number;
  stereo:          boolean;
  sampleRate:      number;
  /**
   * Voice Processing I/O (AGC + noise suppression + echo cancellation) via
   * AVAudioSession mode .videoChat — hardware-level, tuned for a single
   * dominant voice close to the mic. Built for solo Dictaphone Mode, not
   * multi-speaker Interview capture (its AGC locks onto one voice and can
   * suppress a second speaker; it also forces mono). Defaults to false.
   */
  voiceProcessing?: boolean;
}

export interface EigenAudioStopResult {
  durationMs: number;
  writeFailed?: boolean;
}

export interface EigenAudioPlugin {
  requestLocationPermission(): Promise<{ granted: boolean }>;
  getLocation(): Promise<{ latitude: number; longitude: number; accuracy: number; timestamp: number }>;
  setKeepAwake(options: { enabled: boolean }): Promise<void>;
  requestPermission(): Promise<{ granted: boolean }>;
  startRecording(options: EigenAudioStartOptions): Promise<void>;
  pauseRecording(): Promise<void>;
  resumeRecording(): Promise<void>;
  stopRecording(): Promise<EigenAudioStopResult>;
  listChunks(options: { sessionId: string }): Promise<{ chunks: EigenAudioChunk[]; writeFailed?: boolean }>;
  readChunk(options: { sessionId: string; index: number }): Promise<{ base64: string }>;
  deleteChunks(options: { sessionId: string }): Promise<void>;
  addListener(
    event: 'chunkSaved',
    cb: (data: { sessionId: string; index: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  getElapsedMs(): Promise<{ value: number }>;
  getMicLevel(): Promise<{ value: number }>;
  mergeChunks(options: { sessionId: string }): Promise<{
    base64: string;
    mimeType: string;
    sizeBytes: number;
    path: string;
  }>;

  // ── Keychain (iOS Security framework) ───────────────────────────────────
  // Replaces capacitor-secure-storage-plugin on iOS, whose bridge call never
  // returned on device and stalled every token refresh at its first step.
  // Resolves { value: null } when the key is absent — absence is not an error.
  keychainGet(options: { key: string }): Promise<{ value: string | null }>;
  keychainSet(options: { key: string; value: string }): Promise<{ value: boolean }>;
  keychainRemove(options: { key: string }): Promise<{ value: boolean }>;

  // ── Dictation (SFSpeechRecognizer) ──────────────────────────────────────
  // Runs through the native plugin, so it reuses the microphone permission the
  // app already holds. Only speech recognition needs its own authorization.
  dictationPermission(): Promise<{
    granted:    boolean;
    speech:     'granted' | 'denied' | 'restricted' | 'prompt';
    microphone: 'granted' | 'denied';
  }>;
  startDictation(options: { locale: string }): Promise<{ started: boolean }>;
  stopDictation(): Promise<{ text: string }>;
  cancelDictation(): Promise<void>;

  addListener(
    event: 'dictationResult',
    cb: (data: { text: string; isFinal: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'dictationLevel',
    cb: (data: { level: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    event: 'dictationError',
    cb: (data: { kind: string; message: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;

  // Fired on a capture failure or system interruption —
  // a call, Siri, another app, or the OS reclaiming the session can force recording
  // to a stop with no method call from JS. See EigenAudioPlugin.swift's
  // handleInterruption(_:) for the full contract.
  addListener(
    event: 'recordingInterrupted',
    cb: (event: { elapsedMs?: number }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  /** The system interruption ended and the plugin auto-resumed successfully. */
  addListener(
    event: 'recordingResumed',
    cb: () => void,
  ): Promise<{ remove: () => Promise<void> }>;
  /** The interruption ended but auto-resume was not offered or failed — stays paused. */
  addListener(
    event: 'recordingInterruptionEnded',
    cb: (data: { canAutoResume: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

export const EigenAudio = registerPlugin<EigenAudioPlugin>('EigenAudioPlugin');

// ── Mic level polling helper ───────────────────────────────────────────────

let _levelInterval: ReturnType<typeof setInterval> | null = null;

export function startLevelPolling(onLevel: (level: number) => void, intervalMs = 100) {
  stopLevelPolling();
  _levelInterval = setInterval(async () => {
    try {
      const { value } = await EigenAudio.getMicLevel();
      onLevel(value);
    } catch { /* plugin not active */ }
  }, intervalMs);
}

export function stopLevelPolling() {
  if (_levelInterval) clearInterval(_levelInterval);
  _levelInterval = null;
}
