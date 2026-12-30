// recorderStore — single source of truth for the active recording session.
// Owns the state machine, coordinates audio capture + storage + streaming.
//
// Two recording paths, ONE live-stream transport:
//
//   syncMode='stream' + ksId + devId + online
//     → PcmCapture (AudioWorklet, mono 16 kHz) + LiveStreamClient (WebSocket PCM16)
//     → no local WebM chunks; all audio streamed to EigenVertex in realtime
//
//   syncMode='local' (or stream without backend context)
//     → AudioRecorder (web MediaRecorder, WebM) or NativeAudioRecorder (iOS)
//     → chunks saved to IndexedDB; batch-upload / share later

import { writable, get } from 'svelte/store';
import { isEndedOnServer, RECONCILE_MAX_SESSIONS, RECONCILE_MIN_INTERVAL_MS, RECONCILE_CONCURRENCY } from './sessionReconcile';
import type {
  RecorderStoreState,
  RecorderState,
  CreateSessionParams,
  LocalKnowledgeSession,
  AudioChunkMetadata,
  LiveStreamState,
  SyncMode,
} from './types';
import { AudioRecorder, getSupportedMimeType } from './audioRecorder';
import { NativeAudioRecorder } from './nativeAudioRecorder';
import { PcmCapture } from './pcmCapture';
import { LiveStreamClient } from './liveStreamClient';
import { offlineStorage } from './offlineStorage';
import { chunkQueue } from './chunkQueue';
import { mockRecorderApi } from './mockRecorderApi';
import { generateLocalId, getBrowserName } from './utils';
import { isNative } from '$lib/platform';
import { getAudioEngine } from './audioEngine';
import {
  startNowKnowledgeSession,
  syncKnowledgeSessionFromRecorder,
  registerKnowledgeSessionDevice,
  startKnowledgeSession,
  attachRelatedThreads,
  resumeKnowledgeSession,
  stopKnowledgeSession,
  stopRecordingDevice,
  uploadAudioChunk,
  buildDevicePayload,
  toParticipantPayload,
  audioRecovery,
  getKnowledgeSessionServerState,
} from './knowledgeSessionApi';
import { getUser, isAuthenticated, authStore } from '$lib/auth/auth';
import { ApiError } from '$lib/auth/api';

const DEFAULT_CHUNK_MS = 5000;

const INITIAL: RecorderStoreState = {
  state:            'idle',
  currentSession:   null,
  chunks:           [],
  elapsedMs:        0,
  isOnline:         typeof navigator !== 'undefined' ? navigator.onLine : true,
  micLevel:         0,
  errorMessage:     null,
  totalSizeBytes:   0,
  chunkDurationMs:  DEFAULT_CHUNK_MS,
  syncMode:         'local',
  liveStreamState:  'idle',
  framesStreamed:   0,
  streamPulse:      false,
  wasInterrupted:   false,
  voiceProcessingEnabled: false,
  savingStep:       null,
};

// ── Internal mutable state ───────────────────────────────────

// Local-mode recorder (web MediaRecorder or iOS native)
let recorder: AudioRecorder | NativeAudioRecorder | null = null;

// PCM stream-mode capture + WebSocket client
let pcmCapture: PcmCapture | null = null;
let liveClient: LiveStreamClient | null = null;

// Local backup MediaRecorder — runs on the same stream as PcmCapture.
// Saves a local WebM copy to IndexedDB so Share Audio works in stream mode.
let localBackupMR: MediaRecorder | null = null;
let localBackupBlobs: Blob[] = [];
let localBackupMimeType = '';

// Fatal error code from the live stream WebSocket — set by onFatal, cleared
// at startRecording(). If 'realtime_resume_unavailable', the stop path
// uploads the full local backup via /audio-recovery to repair the session.
let streamFatalCode: string | null = null;

let timerInterval: ReturnType<typeof setInterval> | null = null;
let _creating = false; // idempotence guard
let _autoSyncing = false; // guards against overlapping autoSyncPending() sweeps

// Tracks upload promises (local mode) so _finalizeStop can flush before POST /stop
const _inflightUploads = new Map<string, Promise<void>>();

// Starts (or restarts, after a PCM resume rebuilds the capture graph) the
// local backup recorder on the given stream. Appends into the existing
// localBackupBlobs array rather than resetting it, so a rebind after resume
// doesn't drop whatever the previous MediaRecorder instance already flushed
// — the final merged file just has a silent gap matching the pause, same as
// the live stream's own timeline.
function _startBackupRecorder(stream: MediaStream | null): void {
  const backupMime = getSupportedMimeType();
  if (!backupMime || !stream) return;
  try {
    const mr = new MediaRecorder(stream, { audioBitsPerSecond: 96_000, mimeType: backupMime });
    localBackupMimeType = mr.mimeType || backupMime;
    mr.ondataavailable  = (ev) => { if (ev.data?.size > 0) localBackupBlobs.push(ev.data); };
    mr.start(10_000);
    localBackupMR = mr;
  } catch {
    // Backup recorder failed — share will be unavailable but streaming continues
  }
}

// ── Store ────────────────────────────────────────────────────

const { subscribe, update, set } = writable<RecorderStoreState>(INITIAL);

function transition(newState: RecorderState, extra: Partial<RecorderStoreState> = {}) {
  update((s) => ({ ...s, state: newState, errorMessage: null, ...extra }));
}

function setError(msg: string) {
  stopTimer();
  update((s) => ({ ...s, state: 'error', errorMessage: msg }));
}

// ── Attachments ──────────────────────────────────────────────
// Lazy import: the attachment queue must never be able to break audio capture or sync
// (a failed import or a thrown error here is swallowed, by design).
async function attachmentsQueueCall(fn: (q: typeof import('./attachments/attachmentQueue').attachmentQueue) => Promise<void> | void): Promise<void> {
  try {
    const { attachmentQueue } = await import('./attachments/attachmentQueue');
    await fn(attachmentQueue);
  } catch (e) {
    console.warn('[Attachments] queue call failed:', e instanceof Error ? e.message : e);
  }
}

// ── Timer ────────────────────────────────────────────────────
// Handles both PCM (live) and MediaRecorder (local) modes.

function startTimer() {
  stopTimer();
  timerInterval = setInterval(() => {
    if (pcmCapture) {
      // PCM mode — elapsed from capture; level updated via onLevel callback
      update((s) => ({ ...s, elapsedMs: pcmCapture!.getElapsedMs() }));
    } else if (recorder) {
      // Local mode — elapsed + mic level from recorder
      const level = recorder.getMicLevel();
      update((s) => ({
        ...s,
        elapsedMs: recorder!.getElapsedMs(),
        micLevel:  level,
      }));
    }
  }, 100);
}

function stopTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
}

// ── Local-mode chunk handler ─────────────────────────────────
// Called by AudioRecorder / NativeAudioRecorder. Not used in PCM stream mode.

// Each recorder owns its callbacks, including callbacks that outlive the displayed session.
function bindChunkWrites(engine: AudioRecorder | NativeAudioRecorder, id: string, chunkDurationMs: number) {
  const pending = new Set<Promise<void>>();
  let failed = false;
  engine.onChunk = (blob, index, start, end) => {
    const write = handleChunk(id, engine.mimeType || blob.type, blob, index, start, end)
      .catch(() => { failed = true; });
    pending.add(write);
    void write.then(() => pending.delete(write));
  };
  engine.onError = (err) => {
    if (get(recorderStore).state === 'stopping') failed = true;
    else if (recorder === engine) setError(err.message);
  };
  return async (session: LocalKnowledgeSession) => {
    while (pending.size) await Promise.all(pending);
    const latest = await offlineStorage.getSession(id) ?? session;
    return {
      ...latest,
      metadata: {
        ...latest.metadata,
        chunk_duration_ms: chunkDurationMs,
        mime_type: engine.mimeType ?? latest.metadata.mime_type,
        ...(failed ? { audio_write_failed: true } : {}),
      },
    };
  };
}

let finishWrites: ReturnType<typeof bindChunkWrites> | null = null;

async function handleChunk(
  id: string, mimeType: string, blob: Blob, chunkIndex: number, startMs: number, endMs: number,
) {
  const meta: AudioChunkMetadata = {
    local_chunk_id:   generateLocalId(),
    local_session_id: id,
    chunk_index:      chunkIndex,
    start_ms:         startMs,
    end_ms:           endMs,
    mime_type:        mimeType,
    size_bytes:       blob.size,
    saved_at:         new Date().toISOString(),
    uploaded_at:      null,
    status:           'saved',
  };

  // Persist first — never lose audio
  await offlineStorage.saveChunk(meta, blob);

  // A chunk never writes back the session snapshot from before the await.
  const current = get(recorderStore);
  if (current.currentSession?.local_session_id !== id) return;
  update((s) => ({
    ...s,
    chunks: [...s.chunks, meta],
    totalSizeBytes: s.totalSizeBytes + blob.size,
  }));
  if (current.state !== 'recording_offline' && current.state !== 'stopping') return;

  // Streaming upload (local mode + stream syncMode)
  const { syncMode, isOnline, currentSession: sess } = get(recorderStore);
  if (syncMode === 'stream' && isOnline) {
    const ksId  = sess?.knowledge_session_id;
    const devId = sess?.device_id;
    if (!ksId || !devId) {
      await offlineStorage.updateChunkStatus(meta.local_chunk_id, 'pending_sync');
      update((s) => ({
        ...s,
        chunks: s.chunks.map((c) =>
          c.local_chunk_id === meta.local_chunk_id
            ? { ...c, status: 'pending_sync' as const }
            : c
        ),
      }));
      return;
    }

    const uploadPromise = uploadAudioChunk({
      knowledge_session_id: ksId,
      device_id:            devId,
      local_session_id:     meta.local_session_id,
      chunk_index:          meta.chunk_index,
      start_ms:             meta.start_ms,
      end_ms:               meta.end_ms,
      mime_type:            meta.mime_type,
      size_bytes:           meta.size_bytes,
      blob,
    })
      .then(async () => {
        const uploadedAt = new Date().toISOString();
        await offlineStorage.updateChunkStatus(meta.local_chunk_id, 'uploaded', uploadedAt);
        if (get(recorderStore).currentSession?.local_session_id !== id) return;
        update((s) => ({
          ...s,
          framesStreamed: s.framesStreamed + 1,
          chunks: s.chunks.map((c) =>
            c.local_chunk_id === meta.local_chunk_id
              ? { ...c, status: 'uploaded' as const, uploaded_at: uploadedAt }
              : c
          ),
        }));
      })
      .catch(() => {
        // Stays 'saved' — _flushUploads will retry on stop
      })
      .finally(() => {
        _inflightUploads.delete(meta.local_chunk_id);
      });
    _inflightUploads.set(meta.local_chunk_id, uploadPromise);
  }
}

// ── Flush helper (local mode) ────────────────────────────────
// Waits for in-flight chunk uploads and retries any still-pending.
// Skipped in PCM stream mode (no local chunks).

async function _flushUploads(session: LocalKnowledgeSession): Promise<void> {
  if (_inflightUploads.size > 0) {
    await Promise.allSettled([..._inflightUploads.values()]);
  }

  const ksId  = session.knowledge_session_id;
  const devId = session.device_id;
  if (!ksId || !devId) return;

  const allChunks = await offlineStorage.getChunksMeta(session.local_session_id);
  const toRetry   = allChunks.filter(
    (c) => c.status === 'saved' || c.status === 'pending_sync'
  );
  if (toRetry.length === 0) return;

  await Promise.allSettled(
    toRetry.map(async (chunk) => {
      const blob = await offlineStorage.getChunkBlob(chunk.local_chunk_id);
      if (!blob) return;
      try {
        await uploadAudioChunk({
          knowledge_session_id: ksId,
          device_id:            devId,
          local_session_id:     chunk.local_session_id,
          chunk_index:          chunk.chunk_index,
          start_ms:             chunk.start_ms,
          end_ms:               chunk.end_ms,
          mime_type:            chunk.mime_type,
          size_bytes:           chunk.size_bytes,
          blob,
        });
        const uploadedAt = new Date().toISOString();
        await offlineStorage.updateChunkStatus(chunk.local_chunk_id, 'uploaded', uploadedAt);
        update((s) => ({
          ...s,
          framesStreamed: s.framesStreamed + 1,
          chunks: s.chunks.map((c) =>
            c.local_chunk_id === chunk.local_chunk_id
              ? { ...c, status: 'uploaded' as const, uploaded_at: uploadedAt }
              : c
          ),
        }));
      } catch {
        // Stays 'saved' for manual retry later
      }
    })
  );
}

// ── Syncable predicate ──────────────────────────────────────────
//
// True when a local session should be offered — manually (OfflineSessionsList's
// Sync action) or automatically (autoSyncPending() below) — for sync: never
// sent (no backend session), or a flush that got created server-side but did
// not finish (e.g. /stop timed out), with at least one recorded chunk.
// Exported and shared by both callers so they can never silently disagree
// about what counts as "pending" — this file already has enough history of
// bugs caused by two copies of the same rule drifting apart.

const SYNCABLE_STATUSES = new Set(['recording_offline', 'stopped_local', 'paused', 'mock_uploading', 'error']);

export function isSessionSyncable(session: LocalKnowledgeSession, chunkCount: number): boolean {
  const halfFlushed = !!(session.knowledge_session_id && session.device_id && session.metadata?.recorded_offline);
  return !session.metadata?.audio_write_failed && SYNCABLE_STATUSES.has(session.status)
    && (!session.knowledge_session_id || halfFlushed)
    && chunkCount > 0;
}

// ── Stop-with-retry helper ─────────────────────────────────────
//
// Shared by _finalizeStop() (live online stop) and mockUpload() (offline-
// flush retry): retries a device-stop call up to 3 times on a retriable
// ApiError (network/timeout/5xx), and treats a 409 (session already
// terminal) as success rather than failure — a retry after a dropped
// response whose first attempt actually succeeded server-side must not
// re-fail just because the session has already moved on.

async function _stopWithRetry(stopFn: () => Promise<void>): Promise<void> {
  let stopErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await stopFn();
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) return;
      stopErr = e;
      if (!(e instanceof ApiError && e.retriable)) break;
    }
  }
  throw stopErr;
}

// ── Backend stop decision ───────────────────────────────────────
//
// Device-stop when device_id is available, falling back to the deprecated
// meeting-level /stop otherwise. Exported (test-only, underscore-prefixed
// per this file's convention) because the surrounding _finalizeStop() has
// enough native/PCM/MediaRecorder machinery around it that an end-to-end
// test would mock far more than this decision itself warrants.
//
// Verified invariant (createSession(): Flow A lines ~484-487 + 506; Flow
// B/C lines ~548-551 + 559): device_id is always registered together with
// knowledge_session_id whenever a session is created online+authed, and
// startRecording()'s own entry gate for stream mode (~line 670) requires
// both truthy before capture can even begin — so device_id is normally
// guaranteed non-null here. The one confirmed exception: a user selects a
// planned session while online (so recordable sessions load), then goes
// offline or signs out in the instant between that and tapping Start —
// createSession()'s shouldSync branch (registration included) is skipped
// entirely, leaving knowledge_session_id set but device_id null. If the
// network returns mid-recording, isOnline flips true and this still runs.
// Narrow, but real — hence the explicit fallback below rather than a
// non-null assertion.

export async function _stopSessionBackend(
  session: LocalKnowledgeSession,
  ksId: string,
  syncMode: SyncMode,
): Promise<void> {
  if (session.device_id) {
    await _stopWithRetry(() => stopRecordingDevice(ksId, session.device_id!));
  } else {
    console.warn(
      `[Recorder] _finalizeStop: no device_id (mode=${syncMode}, local_session_id=${session.local_session_id}) — falling back to the deprecated meeting-level /stop.`,
    );
    await stopKnowledgeSession(ksId);
  }
}

// ── Backend stop: deadline, recorded reason, automatic retry ─────────────
//
// The record's end screen must never wait on the server indefinitely. Past
// BACKEND_STOP_DEADLINE_MS the screen is shown with a warning, the session stays
// 'stopped_local' with `backend_stop_pending`, and the stop is retried — the
// request already in flight keeps going and is honoured if it lands late.
//
// Not covered by autoSyncPending's sweep: a stream-mode session already has a
// knowledge_session_id, so isSessionSyncable() (which only re-flushes "half
// flushed" offline sessions) skips it. Hence the dedicated retry below.

export const BACKEND_STOP_DEADLINE_MS = 45_000;
const STOP_RETRY_DELAYS_MS = [20_000, 60_000, 180_000, 300_000];

/** Why the server stop was not confirmed — kept in the session so it can be read after the fact. */
export interface BackendStopIssue {
  kind:     'timeout' | 'error' | 'offline';
  message:  string;
  status:   number | null;
  at:       string;
  attempts: number;
}

type StopOutcome =
  | { type: 'confirmed' }
  | { type: 'failed'; error: unknown }
  /** `late()` starts honouring the still-running request's eventual result; call it once the session is saved. */
  | { type: 'deadline'; late: () => void };

function _raceStop(p: Promise<void>, ms: number, late: () => void): Promise<StopOutcome> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ type: 'deadline', late }), ms);
    p.then(
      () => { clearTimeout(timer); resolve({ type: 'confirmed' }); },
      (error) => { clearTimeout(timer); resolve({ type: 'failed', error }); },
    );
  });
}

function _issueFromError(error: unknown, attempts: number): BackendStopIssue {
  const apiErr = error instanceof ApiError ? error : null;
  return {
    kind:     'error',
    message:  error instanceof Error ? error.message : String(error),
    status:   apiErr ? apiErr.status : null,
    at:       new Date().toISOString(),
    attempts,
  };
}

function _isStopPending(s: LocalKnowledgeSession): boolean {
  return s.status === 'stopped_local' && !!s.knowledge_session_id && s.metadata?.backend_stop_pending === true;
}

const _stopsInFlight = new Set<string>();
let _stopRetryTimer: ReturnType<typeof setTimeout> | null = null;
let _retryingStops = false;

/**
 * The server ended this record: mark it synced and drop the "stop not confirmed" state. Never touches audio:
 * chunks stay exactly as they are. `onlyFrom` guards against a concurrent writer having moved the session on.
 */
async function _applySynced(
  localSessionId: string,
  extra: Record<string, unknown> = {},
  onlyFrom?: LocalKnowledgeSession['status'],
  serverEndedAt?: string | null,
): Promise<boolean> {
  const stored = await offlineStorage.getSession(localSessionId);
  if (!stored || stored.status === 'synced' || stored.metadata.audio_write_failed) return false;
  if (onlyFrom && stored.status !== onlyFrom) return false;
  const { backend_stop_issue: _i, ...rest } = stored.metadata;
  const synced: LocalKnowledgeSession = {
    ...stored,
    status: 'synced',
    ended_at: stored.ended_at ?? serverEndedAt ?? null,
    metadata: { ...rest, backend_stopped: true, backend_stop_pending: false, ...extra },
  };
  await offlineStorage.saveSession(synced);
  if (get(recorderStore).currentSession?.local_session_id === localSessionId) {
    update((st) => ({ ...st, state: 'synced', currentSession: synced }));
  }
  return true;
}

async function _markStopConfirmed(localSessionId: string): Promise<void> {
  await _applySynced(localSessionId);
}

async function _recordStopIssue(localSessionId: string, issue: BackendStopIssue): Promise<void> {
  const stored = await offlineStorage.getSession(localSessionId);
  if (!stored || stored.status === 'synced') return;
  const attempts = ((stored.metadata?.backend_stop_issue as BackendStopIssue | undefined)?.attempts ?? 0) + 1;
  const next: LocalKnowledgeSession = {
    ...stored,
    metadata: { ...stored.metadata, backend_stop_pending: true, backend_stop_issue: { ...issue, attempts } },
  };
  await offlineStorage.saveSession(next);
  if (get(recorderStore).currentSession?.local_session_id === localSessionId) {
    update((st) => ({ ...st, currentSession: next }));
  }
}

/**
 * One stop attempt bounded by the deadline. A request still running at the deadline is NOT cancelled: its
 * eventual result is applied to the stored session (confirmed → synced, failed → reason recorded).
 */
async function _attemptBackendStop(session: LocalKnowledgeSession, ksId: string, syncMode: SyncMode): Promise<StopOutcome> {
  const id = session.local_session_id;
  _stopsInFlight.add(id);
  const stop = _stopSessionBackend(session, ksId, syncMode);
  const late = () => {
    stop.then(
      () => _markStopConfirmed(id),
      (e) => _recordStopIssue(id, _issueFromError(e, 0)),
    ).catch(() => { /* storage unavailable — nothing more can be recorded */ }).finally(() => _stopsInFlight.delete(id));
  };
  const outcome = await _raceStop(stop, BACKEND_STOP_DEADLINE_MS, late);
  if (outcome.type !== 'deadline') _stopsInFlight.delete(id);
  return outcome;
}

// ── Reconciliation with the server ─────────────────────────────────────────
//
// A record can be ended server-side while the app still says "Local" (the stop response never reached us).
// Ask the server; if it has ended the record, mark it synced WITHOUT sending any audio.
//
// Deliberately limited to 'stopped_local' with a backend id. 'recording_offline' is left alone: that is an
// interrupted recording whose local audio can be LONGER than what the server received, and calling it synced
// would stop the remainder from ever being sent.

const _lastReconcileAt = new Map<string, number>();
let _reconciling: Promise<number> | null = null;

async function _reconcileSessions(sessions: LocalKnowledgeSession[], skipId?: string): Promise<Set<string>> {
  const done = new Set<string>();
  const now = Date.now();
  const candidates = sessions
    .filter((s) => s.status === 'stopped_local' && !!s.knowledge_session_id
      && s.local_session_id !== skipId
      && !_stopsInFlight.has(s.local_session_id)
      && now - (_lastReconcileAt.get(s.local_session_id) ?? -Infinity) >= RECONCILE_MIN_INTERVAL_MS)
    .slice(0, RECONCILE_MAX_SESSIONS);                                  // getAllSessions() is newest-first

  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const session = candidates[next++];
      _lastReconcileAt.set(session.local_session_id, Date.now());        // errors count too: no hammering
      try {
        const server = await getKnowledgeSessionServerState(session.knowledge_session_id!);
        if (!isEndedOnServer(server)) continue;
        const applied = await _applySynced(
          session.local_session_id,
          { reconciled: { at: new Date().toISOString(), server_status: server.status, server_ended_at: server.ended_at } },
          'stopped_local',
          server.ended_at,
        );
        if (applied) done.add(session.local_session_id);
      } catch { /* unknown to the server, signed out, offline…: leave the record as it is */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, candidates.length) }, worker));
  return done;
}

/** Retry every session whose stop was not confirmed. Safe to call often: skips what is already in flight. */
async function _retryPendingStops(skipId?: string, known?: LocalKnowledgeSession[]): Promise<void> {
  if (_retryingStops) return;
  _retryingStops = true;
  try {
    for (const session of known ?? await offlineStorage.getAllSessions()) {
      if (!_isStopPending(session) || session.local_session_id === skipId || _stopsInFlight.has(session.local_session_id)) continue;
      const outcome = await _attemptBackendStop(session, session.knowledge_session_id!, 'stream');
      if (outcome.type === 'confirmed') await _markStopConfirmed(session.local_session_id);
      else if (outcome.type === 'failed') await _recordStopIssue(session.local_session_id, _issueFromError(outcome.error, 0));
      else { outcome.late(); await _recordStopIssue(session.local_session_id, { kind: 'timeout', message: `No answer from the server after ${BACKEND_STOP_DEADLINE_MS / 1000} s`, status: null, at: new Date().toISOString(), attempts: 0 }); }
    }
  } finally {
    _retryingStops = false;
  }
}

/** While the app stays open: retry at 20 s, 1 min, 3 min, 5 min. Later retries come from reconnection, foreground and launch. */
function _scheduleStopRetry(attempt = 0): void {
  if (_stopRetryTimer || attempt >= STOP_RETRY_DELAYS_MS.length) return;
  _stopRetryTimer = setTimeout(async () => {
    _stopRetryTimer = null;
    try {
      if (isAuthenticated() && get(recorderStore).isOnline) { await recorderStore.reconcileWithServer(); await _retryPendingStops(); }
      const stillPending = (await offlineStorage.getAllSessions()).some(_isStopPending);
      if (stillPending) _scheduleStopRetry(attempt + 1);
    } catch { /* the next trigger will try again */ }
  }, STOP_RETRY_DELAYS_MS[attempt]);
}

// ── Stop helper ──────────────────────────────────────────────
// Shared final step for both recording paths.

async function _finalizeStop(
  session: LocalKnowledgeSession,
  finalMs: number
): Promise<void> {
  const { syncMode, isOnline } = get(recorderStore);
  const ksId = session.metadata.audio_write_failed ? null : session.knowledge_session_id;

  // Local mode: flush any pending chunk uploads before POST /stop
  if (ksId && isOnline && syncMode !== 'local') {
    update((s) => ({ ...s, savingStep: 'uploading' }));
    await _flushUploads(session);
  }

  let backendStopped = false;
  let stopIssue: BackendStopIssue | null = null;
  let stopOutcome: StopOutcome | null = null;

  if (ksId && isOnline && syncMode !== 'local') {
    update((s) => ({ ...s, savingStep: 'finalizing' }));
    const outcome = stopOutcome = await _attemptBackendStop(session, ksId, syncMode);
    if (outcome.type === 'confirmed') {
      backendStopped = true;
    } else if (outcome.type === 'failed') {
      stopIssue = _issueFromError(outcome.error, 1);
      update((s) => ({ ...s, errorMessage: `Backend stop failed: ${stopIssue!.message}` }));
    } else {
      stopIssue = { kind: 'timeout', message: `No answer from the server after ${BACKEND_STOP_DEADLINE_MS / 1000} s`, status: null, at: new Date().toISOString(), attempts: 1 };
    }
  } else if (ksId && syncMode !== 'local') {
    stopIssue = { kind: 'offline', message: 'Offline at the end of the recording', status: null, at: new Date().toISOString(), attempts: 0 };
  }

  const finalStatus = backendStopped ? 'synced' : 'stopped_local';

  const { backend_stop_issue: _prev, ...baseMetadata } = session.metadata;
  const updatedSession: LocalKnowledgeSession = {
    ...session,
    status:      finalStatus,
    ended_at:    new Date().toISOString(),
    duration_ms: finalMs,
    metadata: {
      ...baseMetadata,
      backend_stopped: backendStopped,
      // A reason is only kept while the stop is unconfirmed; the end screen warns and a retry is scheduled.
      backend_stop_pending: stopIssue !== null,
      ...(stopIssue ? { backend_stop_issue: stopIssue } : {}),
    },
  };
  await offlineStorage.saveSession(updatedSession);
  if (stopOutcome?.type === 'deadline') stopOutcome.late();   // only now: a late success must not be overwritten by the save above
  if (stopIssue) _scheduleStopRetry();

  if (get(recorderStore).currentSession?.local_session_id !== session.local_session_id) return;
  // Reflect the real outcome in the UI state: 'synced' when the backend
  // confirmed stop via POST /stop, 'stopped_local' when it failed or was
  // skipped. This drives the "✓ Synced" badge in UploadQueueStatus and
  // the synced post-actions block in RecorderMiniK7.
  update((s) => ({
    ...s,
    state:            finalStatus as import('./types').RecorderState,
    liveStreamState:  'idle',
    currentSession:   updatedSession,
    elapsedMs:        finalMs,
    micLevel:         0,
    savingStep:       null,
  }));
}

// ── Public store API ─────────────────────────────────────────

export const recorderStore = {
  subscribe,

  /**
   * Position on the audio timeline (ms, pauses excluded — the transcript's
   * referential) at this very instant. Used to place an attachment.
   *
   * Reads the audio clock directly instead of state.elapsedMs: that field is
   * refreshed by a 100 ms setInterval which can lag or freeze while a native
   * view (camera, file picker) is on screen, so it would put the attachment
   * where the recording WAS, not where it is. Web and PCM clocks are
   * Date-differential (immune to frozen timers); the native clock lives in
   * Swift and is read on demand.
   */
  async getCaptureOffsetMs(): Promise<number> {
    if (pcmCapture) return Math.max(0, Math.round(pcmCapture.getElapsedMs()));
    if (recorder) {
      const ms = 'refreshElapsedMs' in recorder && typeof recorder.refreshElapsedMs === 'function'
        ? await recorder.refreshElapsedMs()
        : recorder.getElapsedMs();
      return Math.max(0, Math.round(ms));
    }
    return Math.max(0, Math.round(get(recorderStore).elapsedMs));
  },

  // ── Init ──────────────────────────────────────────────────

  init() {
    chunkQueue.init(mockRecorderApi);
    void attachmentsQueueCall((q) => q.start());

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        update((s) => ({ ...s, isOnline: true }));
        // "Backend access recovered" — exactly the trigger for an automatic
        // sync sweep. No-op for an anonymous user or an already-running sweep;
        // see autoSyncPending()'s own guards.
        void recorderStore.autoSyncPending();
        // (the attachment queue also listens to 'online' itself; this covers the foreground path below)
      });
      window.addEventListener('offline', () => update((s) => ({ ...s, isOnline: false })));

      // iOS suspends the WebView without re-running any of this, so returning
      // to the foreground needs its own signal — the same reasoning and the
      // same native/web split as startAuthLifecycle() in pkceFlow.ts, kept
      // separate here because this module's concern (pending local sessions)
      // is unrelated to that one's (token freshness).
      const onForeground = () => {
        void recorderStore.autoSyncPending();
        void attachmentsQueueCall((q) => q.kick());
      };
      if (isNative()) {
        import('@capacitor/app').then(({ App }) => {
          App.addListener('appStateChange', ({ isActive }: { isActive: boolean }) => {
            if (isActive) onForeground();
          });
        }).catch(() => {/* native plugin unavailable — no-op */});
      } else {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') onForeground();
        });
        window.addEventListener('focus', onForeground);
      }
    }

    const defaultMode: import('./types').SyncMode = isAuthenticated() ? 'stream' : 'local';
    update((s) => ({ ...s, syncMode: defaultMode }));

    if (typeof window !== 'undefined') {
      authStore.subscribe((user) => {
        update((s) => ({ ...s, syncMode: user ? 'stream' : 'local' }));
        // Covers both "just signed in" and the initial call every Svelte
        // store subscription fires immediately with the current value — so
        // an already-authenticated, already-online launch sweeps once here
        // with no separate "check at startup" path needed.
        if (user) void recorderStore.autoSyncPending();
      });
    }
  },

  setChunkDuration(ms: number) {
    update((s) => ({ ...s, chunkDurationMs: ms }));
  },

  setSyncMode(mode: import('./types').SyncMode) {
    update((s) => ({ ...s, syncMode: mode, framesStreamed: 0, streamPulse: false }));
  },

  // ── Session lifecycle ──────────────────────────────────────

  async createSession(params: CreateSessionParams): Promise<string> {
    if (_creating) throw new Error('Session creation already in progress');
    _creating = true;
    try {
      transition('creating_local_session');

      const now        = new Date().toISOString();
      const online     = get(recorderStore).isOnline;
      const authed     = isAuthenticated();
      const shouldSync = authed && online;
      // Default ON for solo Dictaphone Mode (session_type 'voice_note') on iOS
      // only — Voice Processing I/O's AGC locks onto one dominant voice, the
      // opposite of what multi-speaker Interview capture needs. User-visible
      // and overridable via setVoiceProcessing() before the first REC.
      const defaultVoiceProcessing = isNative() && params.session_type === 'voice_note';

      // Keep only the reference, both for start-now and for a later offline flush.
      const visitMetadata = params.visit ? {
        external_visit: {
          source: 'pytune' as const,
          id: params.visit.id,
          ...(params.visit.piano !== undefined ? { piano: params.visit.piano } : {}),
        },
      } : {};

      const draft: LocalKnowledgeSession = {
        local_session_id:     generateLocalId(),
        remote_session_id:    null,
        knowledge_session_id: params.knowledge_session_id ?? null,
        room_id:              null,
        device_id:            null,
        title:                params.title.trim() || 'Untitled Session',
        session_type:         params.session_type,
        mode:                 shouldSync ? 'online' : 'offline',
        subject:              params.subject,
        agenda:               params.agenda,
        participants:         params.participants,
        location_label:       params.location_label,
        thread_id:            params.thread_id ?? null,
        related_thread_ids:   params.related_thread_ids ?? [],
        created_at:           now,
        started_at:           null,
        ended_at:             null,
        duration_ms:          0,
        status:               'draft',
        metadata: {
          ...visitMetadata,
          recorded_offline: !shouldSync,
          device_name:      navigator?.platform ?? 'unknown',
          browser:          getBrowserName(),
        },
      };

      await offlineStorage.saveSession(draft);

      if (shouldSync) {
        let knowledgeSessionId = params.knowledge_session_id ?? null;

        // Recorder geolocation is the source of truth at Start time — it always
        // wins over any location previously entered in the app for a planned session.
        const geoLat   = params.geo_lat ?? null;
        const geoLng   = params.geo_lng ?? null;
        const surface  = params.recorder_surface
          ?? (knowledgeSessionId ? 'existing_session_form'
              : draft.session_type === 'voice_note' ? 'record_now' : 'new_session_form');
        const metadataJson = {
          ...visitMetadata,
          recorder_surface: surface,
          // Capture profile (two-level schema per §3.C of the start-contract)
          // capture_profile: top-level audio source for the session
          // capture_profile_id: UI profile that was selected (for analytics/context)
          capture_profile:    params.audio_source ?? 'microphone_only',
          capture_profile_id: params.capture_profile_id ?? null,
          // ── TEMPORARY — compatibility keys per contract §6 ─────────────────
          // remote_participants, companion_recommended, companion_required_for_remote_audio
          // are free JSON keys until the backend promotes them to first-class fields.
          // See docs/eigen-recorder-companion-session-start-contract.md §6:
          //   "À terme, remote_participants et capture_profile doivent devenir des champs
          //    de contrat de première classe plutôt que des clés JSON libres."
          // Replace with typed API fields once the backend schema is updated.
          // ──────────────────────────────────────────────────────────────────
          remote_participants:            params.remote_participants ?? null,
          companion_recommended:          params.audio_source !== 'microphone_only',
          companion_required_for_remote_audio: params.remote_participants === true,
          capture_routing: {
            knowledge_intent: params.knowledge_intent
              ?? (draft.session_type === 'voice_note'
                ? 'personal_note' : params.project_id ? 'operate_project' : 'undecided'),
            target_type: params.target_type
              ?? (params.target_corpus_id ? 'corpus' : params.project_id ? 'project' : 'inbox'),
            target_corpus_id: params.target_corpus_id ?? null,
            thread_id: params.thread_id ?? null,
          },
          location_source:  geoLat !== null && geoLng !== null ? 'recorder_geolocation'
                            : draft.location_label ? 'manual_entry' : 'unavailable',
        };

        try {
          let roomId: string | null = null;

          if (knowledgeSessionId) {
            // ── Flow A — planned session ──────────────────────────────────
            // B3: recorder-sync is a TRUE PATCH — only recorder-owned fields are sent.
            // Location is always recorder-owned (source of truth per contract §2.C).
            // Title, subject, agenda, participants are only sent if the user actually
            // modified them from the planned session's values (tracked via recorder_modified_fields).
            // This prevents the recorder from silently overwriting rich Studio data with empty values.
            const mf = params.recorder_modified_fields;
            await syncKnowledgeSessionFromRecorder(knowledgeSessionId, {
              // Routing: always sent when recorder has context
              target_corpus_id:    params.target_corpus_id ?? null,
              thread_id:           params.thread_id ?? null,
              project_id:          params.project_id ?? null,
              interaction_subtype: params.interaction_subtype,
              business_context:    params.business_context,
              // Location: always recorder-owned
              location_label:      draft.location_label,
              geo_lat:             geoLat,
              geo_lng:             geoLng,
              // Content fields: only send if recorder modified them
              title:               mf?.has('title')        ? draft.title : undefined,
              subject:             mf?.has('subject')      ? (draft.subject || null) : undefined,
              agenda:              mf?.has('agenda')        ? (draft.agenda  || null) : undefined,
              participants:        mf?.has('participants')  ? toParticipantPayload(draft.participants) : undefined,
              // Do NOT send session_type or mode — the planned session owns those.
              metadata_json:       metadataJson,
            });

            const deviceRes = await registerKnowledgeSessionDevice(
              knowledgeSessionId,
              buildDevicePayload()
            );

            // B2: start / resume / skip — conditional on the planned session's current status.
            //   'recording' → already live, skip POST /start (would be a no-op or 409)
            //   'paused'    → POST /resume (reuses device, monotone frame_index)
            //   other       → POST /start (normal path for 'draft' / 'ready')
            const plannedStatus = params.planned_session_status ?? '';
            if (plannedStatus === 'recording') {
              // Already live — device registered, nothing more to do here.
            } else if (plannedStatus === 'paused') {
              await resumeKnowledgeSession(knowledgeSessionId);
            } else {
              await startKnowledgeSession(knowledgeSessionId);
            }
            void attachRelatedThreads(knowledgeSessionId, params.related_thread_ids);

            const withDevice: LocalKnowledgeSession = {
              ...draft,
              knowledge_session_id: knowledgeSessionId,
              room_id:              roomId,   // Flow A: room_id not returned here; client fetches via room endpoint if needed
              device_id:            deviceRes.id,
              mode:                 'online',
              status:               'ready',
              metadata: { ...draft.metadata, recorded_offline: false, ...metadataJson },
            };
            await offlineStorage.saveSession(withDevice);

            transition('ready', { currentSession: withDevice, chunks: [], elapsedMs: 0, totalSizeBytes: 0, voiceProcessingEnabled: defaultVoiceProcessing });
            return withDevice.local_session_id;

          } else {
            // ── Flow B / C — new capture ──────────────────────────────────
            // startNow() creates the session + Room atomically and returns
            // status 'recording'. Do NOT call POST /start afterward.
            //
            // Idempotency: request_id is sent so the backend can deduplicate
            // retries. If the backend doesn't yet honor request_id, the client
            // should search GET /recordable before retrying to avoid duplicates.
            const started = await startNowKnowledgeSession({
              title:               draft.title !== 'Untitled Session' ? draft.title : undefined,
              session_type:        draft.session_type as import('./knowledgeSessionApi').KnowledgeSessionType,
              interaction_subtype: params.interaction_subtype ?? null,
              business_context:    params.business_context ?? null,
              knowledge_intent:    params.knowledge_intent,
              target_type:         params.target_type,
              workspace_id:        params.workspace_id ?? null,
              project_id:          params.project_id ?? null,
              target_corpus_id:    params.target_corpus_id ?? null,
              thread_id:           params.thread_id ?? null,
              subject:             draft.subject || null,
              agenda:              draft.agenda  || null,
              location_label:      draft.location_label,
              geo_lat:             geoLat,
              geo_lng:             geoLng,
              participants:        toParticipantPayload(draft.participants),
              metadata_json:       metadataJson,
              request_id:          draft.local_session_id,  // stable client key for idempotency
            });

            knowledgeSessionId = started.id;
            roomId             = started.room_id ?? null;
            void attachRelatedThreads(knowledgeSessionId, params.related_thread_ids);

            const deviceRes = await registerKnowledgeSessionDevice(
              knowledgeSessionId,
              buildDevicePayload()
            );

            const withDevice: LocalKnowledgeSession = {
              ...draft,
              // Use backend-returned title if we sent none or it was auto-generated
              title:                started.title || draft.title,
              knowledge_session_id: knowledgeSessionId,
              room_id:              roomId,
              device_id:            deviceRes.id,
              mode:                 'online',
              status:               'ready',
              metadata: { ...draft.metadata, recorded_offline: false, ...metadataJson },
            };
            await offlineStorage.saveSession(withDevice);

            transition('ready', { currentSession: withDevice, chunks: [], elapsedMs: 0, totalSizeBytes: 0, voiceProcessingEnabled: defaultVoiceProcessing });
            return withDevice.local_session_id;
          }

        } catch (err) {
          const fallback: LocalKnowledgeSession = {
            ...draft,
            knowledge_session_id: params.knowledge_session_id ?? null,
            room_id:              null,
            mode:                 'offline',
            status:               'draft',
            metadata: { ...draft.metadata, recorded_offline: true },
          };
          await offlineStorage.saveSession(fallback);
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Backend unavailable — ${msg}`);
        }
      }

      const ready = { ...draft, status: 'ready' as const };
      await offlineStorage.saveSession(ready);
      transition('ready', { currentSession: ready, chunks: [], elapsedMs: 0, totalSizeBytes: 0, voiceProcessingEnabled: defaultVoiceProcessing });
      return ready.local_session_id;

    } finally {
      _creating = false;
    }
  },

  async loadSession(localSessionId: string): Promise<void> {
    const session = await offlineStorage.getSession(localSessionId);
    if (!session) throw new Error(`Session not found: ${localSessionId}`);

    const chunks = await offlineStorage.getChunksMeta(localSessionId);
    const totalSizeBytes = chunks.reduce((acc, c) => acc + c.size_bytes, 0);

    const stateMap: Partial<Record<string, RecorderState>> = {
      draft:             'ready',
      ready:             'ready',
      recording_offline: 'stopped_local',
      paused:            'stopped_local',
      stopped_local:     'stopped_local',
      synced:            'mock_synced',
      mock_uploading:    'stopped_local',
      mock_synced:       'mock_synced',
      error:             'error',
    };

    const uiState: RecorderState = stateMap[session.status] ?? 'stopped_local';

    update((s) => ({
      ...s,
      state:          uiState,
      currentSession: session,
      chunks,
      totalSizeBytes,
      elapsedMs:      session.duration_ms,
      voiceProcessingEnabled: isNative() && session.session_type === 'voice_note',
    }));
  },

  setVoiceProcessing(enabled: boolean) {
    update((s) => ({ ...s, voiceProcessingEnabled: enabled }));
  },

  // ── Microphone ────────────────────────────────────────────

  async requestMicrophone(): Promise<void> {
    transition('mic_permission_required');

    const useNative = isNative() && getAudioEngine() === 'native';
    const r = useNative ? new NativeAudioRecorder() : new AudioRecorder();

    if (!useNative && (typeof navigator === 'undefined' || !navigator.mediaDevices)) {
      update((s) => ({ ...s, state: 'mic_permission_denied', errorMessage: 'Microphone not available in this browser.' }));
      return;
    }

    const result = await r.requestPermission();

    if (result === 'granted') {
      transition('ready');
    } else if (result === 'denied') {
      update((s) => ({
        ...s,
        state: 'mic_permission_denied',
        errorMessage: 'Microphone permission denied. Please allow mic access in browser settings.',
      }));
    } else {
      update((s) => ({
        ...s,
        state: 'mic_permission_denied',
        errorMessage: 'MediaRecorder is not supported in this browser.',
      }));
    }
  },

  // ── Recording controls ────────────────────────────────────

  async startRecording(): Promise<void> {
    const { currentSession, state, chunkDurationMs, syncMode, isOnline, voiceProcessingEnabled } = get(recorderStore);
    if (!currentSession) return;
    if (state !== 'ready') return;

    const ksId  = currentSession.knowledge_session_id;
    const devId = currentSession.device_id;

    // ── PCM STREAM MODE ────────────────────────────────────────────────────
    // Conditions: authenticated stream mode + backend session context available
    if (syncMode === 'stream' && isOnline && ksId && devId) {
      const capture = new PcmCapture();
      const client  = new LiveStreamClient(ksId, devId);

      // Forward WebSocket state changes to store
      client.onStateChange = (liveState: LiveStreamState) => {
        update((s) => ({ ...s, liveStreamState: liveState }));
      };

      // Mic level (from AudioWorklet RMS) → store
      capture.onLevel = (level: number) => {
        update((s) => ({ ...s, micLevel: level }));
      };

      // PCM frame → WebSocket (buffered internally if reconnecting)
      capture.onFrame = (pcm: ArrayBuffer, frameIndex: number, startMs: number, endMs: number) => {
        client.sendFrame(pcm, { frameIndex, startMs, endMs });
        // Pulse animation on every produced frame (including buffered ones)
        update((s) => ({ ...s, streamPulse: true }));
        setTimeout(() => update((s) => ({ ...s, streamPulse: false })), 400);
      };

      // framesStreamed tracks actually-sent frames (not buffered/dropped)
      client.onStats = (stats) => {
        update((s) => ({ ...s, framesStreamed: stats.framesSent }));
      };

      // Fatal server error — realtime stream cannot be resumed.
      // Store the code; the stop path will upload the local backup for recovery.
      streamFatalCode = null;
      client.onFatal = (code) => {
        streamFatalCode = code;
        update((s) => ({ ...s, liveStreamState: 'failed' }));
      };

      capture.onError = (err: Error) => {
        setError(`PCM capture error: ${err.message}`);
      };

      try {
        // Connect first; resolves when WebSocket is open and hello is sent
        await client.connect();
        // Then start the audio capture
        await capture.start();
      } catch (err) {
        capture.stop();
        client.close();
        setError(`Live stream failed to start: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      pcmCapture = capture;
      liveClient = client;

      // Start local backup recorder on the AMPLIFIED stream for Share Audio support.
      // capture.amplifiedStream has the iOS gain stage applied (×10 on iOS, ×1 elsewhere)
      // so the saved file matches what the VU meter and the transcription pipeline see.
      localBackupBlobs = [];
      _startBackupRecorder(capture.amplifiedStream);

      const now = new Date().toISOString();
      const updatedSession: LocalKnowledgeSession = {
        ...currentSession,
        started_at: currentSession.started_at ?? now,
        status:     'recording_offline',
      };
      await offlineStorage.saveSession(updatedSession);

      transition('recording_offline', {
        currentSession: updatedSession,
        framesStreamed: 0,
        liveStreamState: 'streaming',
      });
      startTimer();
      return;
    }

    // ── LOCAL / OFFLINE MODE ───────────────────────────────────────────────

    const useNativeEngine = isNative() && getAudioEngine() === 'native';
    if (useNativeEngine) {
      const native = new NativeAudioRecorder();
      finishWrites = bindChunkWrites(native, currentSession.local_session_id, chunkDurationMs);
      native.onInterrupted = () => {
        if (get(recorderStore).state !== 'recording_offline') return;
        stopTimer();
        update((s) => ({ ...s, state: 'paused', micLevel: 0, wasInterrupted: true }));
      };
      native.onAutoResumed = () => {
        if (get(recorderStore).state !== 'paused') return;
        update((s) => ({ ...s, wasInterrupted: false }));
        transition('recording_offline');
        startTimer();
      };
      native.onInterruptionEnded = () => {
        // Still paused — leave wasInterrupted set so the UI keeps the distinct
        // "Interrupted" wording until the user taps Resume (resumeRecording()
        // below already clears it on success).
      };
      recorder = native;
      try {
        await native.start(currentSession.local_session_id, chunkDurationMs, voiceProcessingEnabled);
      } catch (err) {
        setError(`Native recording failed: ${err instanceof Error ? err.message : String(err)}`);
        recorder = null;
        return;
      }
    } else {
      const web = new AudioRecorder();
      finishWrites = bindChunkWrites(web, currentSession.local_session_id, chunkDurationMs);
      recorder = web;
      try {
        await web.start(chunkDurationMs);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('Permission') || msg.includes('NotAllowed') || msg.includes('denied')) {
          update((s) => ({ ...s, state: 'mic_permission_denied', errorMessage: 'Microphone permission denied.' }));
        } else {
          setError(`Could not start recording: ${msg}`);
        }
        recorder = null;
        return;
      }
    }

    const now = new Date().toISOString();
    const updatedSession: LocalKnowledgeSession = {
      ...currentSession,
      started_at: currentSession.started_at ?? now,
      status:     'recording_offline',
    };
    await offlineStorage.saveSession(updatedSession);

    transition('recording_offline', { currentSession: updatedSession });
    startTimer();
  },

  async pauseRecording(): Promise<void> {
    if (get(recorderStore).state !== 'recording_offline') return;

    if (pcmCapture) {
      // PCM stream mode — tears down the whole capture graph, not just the
      // AudioContext (see pcmCapture.ts: suspend()/resume() alone turned out
      // unreliable on iOS). The backup recorder's track belongs to that now-
      // closed context, so stop it outright rather than pause() it — there's
      // nothing left to resume it onto.
      await pcmCapture.pause();
      if (localBackupMR && localBackupMR.state !== 'inactive') {
        try { localBackupMR.requestData(); } catch { /* already inactive */ }
        try { localBackupMR.stop(); } catch { /* already inactive */ }
      }
    } else {
      try {
        await recorder?.pause();
      } catch (e) {
        // Non-fatal: worst case the mic keeps running under a "paused" UI,
        // which is safe (no audio lost) — unlike a resume failure.
        console.warn('[Recorder] pause() failed natively:', e instanceof Error ? e.message : e);
      }
    }

    stopTimer();
    update((s) => ({ ...s, state: 'paused', micLevel: 0, wasInterrupted: false }));
  },

  async resumeRecording(): Promise<void> {
    if (get(recorderStore).state !== 'paused') return;

    if (pcmCapture) {
      try {
        await pcmCapture.resume();
      } catch (e) {
        // The AudioContext declined to actually resume — same failure class as
        // the native branch below (iOS reclaimed the mic, an interruption the
        // WebAudio path can't observe, or the resume call landed outside the
        // tap's user-gesture window). Surfacing this is the whole point: the
        // worklet is producing zero frames, so silently transitioning to
        // "recording_offline" would show a live timer over a dead stream.
        setError(e instanceof Error ? e.message : 'Could not resume recording — please start a new session.');
        return;
      }
      // resume() just rebuilt the entire capture graph — a brand new
      // AudioContext and amplifiedStream, not the one the old backup
      // recorder was bound to. Start a fresh one on the new stream rather
      // than resuming the old (now-dead) instance.
      _startBackupRecorder(pcmCapture.amplifiedStream);
    } else {
      try {
        await recorder?.resume();
      } catch (e) {
        // The native recorder declined to resume — most likely iOS tore down
        // the audio session during the pause (call, Siri, another app, or a
        // background reclaim) and never told this plugin. Surfacing this as
        // a real error is the whole point of the fix: silently transitioning
        // to "recording_offline" here is what previously left the UI showing
        // an active recording that was capturing nothing.
        setError(e instanceof Error ? e.message : 'Could not resume recording — please start a new session.');
        return;
      }
    }

    transition('recording_offline', { wasInterrupted: false });
    startTimer();
  },

  async stopRecording(): Promise<void> {
    const { currentSession } = get(recorderStore);
    if (!currentSession || (!pcmCapture && !recorder) || get(recorderStore).state === 'stopping') return;

    transition('stopping', { savingStep: null });
    stopTimer();

    // ── PCM STREAM MODE ────────────────────────────────────────────────────
    if (pcmCapture && liveClient) {
      const finalMs = pcmCapture.getElapsedMs();

      // Stop audio capture first (no more frames)
      pcmCapture.stop();
      pcmCapture = null;

      // Drain pending frames, signal backend end-of-recording, then close.
      // commitAndClose() waits for any in-progress reconnect so the commit
      // is never silently dropped when the socket is temporarily down.
      await liveClient.commitAndClose();
      const droppedFrames = liveClient.droppedFrames;
      liveClient = null;

      // Stop backup recorder and save local copy for Share Audio
      if (localBackupMR && localBackupMR.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          localBackupMR!.onstop = () => resolve();
          if (localBackupMR!.state === 'paused') localBackupMR!.resume();
          localBackupMR!.stop();
        });
      }
      if (localBackupBlobs.length > 0) {
        const merged = new Blob(localBackupBlobs, { type: localBackupMimeType || 'audio/webm' });
        const meta: AudioChunkMetadata = {
          local_chunk_id:   generateLocalId(),
          local_session_id: currentSession.local_session_id,
          chunk_index:      0,
          start_ms:         0,
          end_ms:           finalMs,
          mime_type:        localBackupMimeType || 'audio/webm',
          size_bytes:       merged.size,
          saved_at:         new Date().toISOString(),
          uploaded_at:      null,
          // Stream mode: audio already sent via WebSocket — this blob is kept only for
          // Share Audio (offline export). Mark 'backup_only' so _flushUploads ignores it
          // and doesn't upload it again via /audio-chunks.
          status:           'backup_only',
        };
        await offlineStorage.saveChunk(meta, merged);
        const sessionWithMime: LocalKnowledgeSession = {
          ...currentSession,
          metadata: { ...currentSession.metadata, mime_type: meta.mime_type, chunk_duration_ms: finalMs },
        };
        await offlineStorage.saveSession(sessionWithMime);
        update((s) => ({ ...s, chunks: [meta], totalSizeBytes: merged.size, currentSession: sessionWithMime }));
      }
      localBackupMR    = null;
      localBackupBlobs = [];

      // If the transport dropped frames (network truncation), tag the session
      // so the UI or a future recovery flow can surface it to the user.
      if (droppedFrames > 0) {
        const latest = get(recorderStore).currentSession ?? currentSession;
        const taggedSession: LocalKnowledgeSession = {
          ...latest,
          metadata: { ...latest.metadata, server_partial: true, dropped_frames: droppedFrames },
        };
        await offlineStorage.saveSession(taggedSession);
        update((s) => ({ ...s, currentSession: taggedSession }));
      }

      // If the server declared realtime_resume_unavailable, the WebSocket
      // stream is unrecoverable. Upload the full local backup via
      // /audio-recovery so the backend can reassemble and re-transcribe.
      // The local backup is preserved regardless (backup_only status, never
      // auto-deleted) so manual recovery is always possible.
      if (streamFatalCode === 'realtime_resume_unavailable') {
        const sess = get(recorderStore).currentSession ?? currentSession;
        const ksId = sess.knowledge_session_id;
        if (ksId) {
          // Retrieve the blob we just saved to IndexedDB
          const backupChunks = await offlineStorage.getChunksMeta(sess.local_session_id);
          const backupChunk  = backupChunks.find(c => c.status === 'backup_only');
          if (backupChunk) {
            const backupData = await offlineStorage.getChunkBlob(backupChunk.local_chunk_id);
            if (backupData) {
              try {
                await audioRecovery(
                  ksId,
                  sess.device_id ?? '',
                  sess.local_session_id, // stable UUID — safe to retry
                  finalMs,
                  backupData,
                  backupChunk.mime_type,
                );
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error('[recorderStore] audio-recovery upload failed:', msg);
                // Non-fatal — local backup preserved; user can retry from Sessions
              }
            }
          }
        }
        streamFatalCode = null;
      }

      await _finalizeStop(get(recorderStore).currentSession ?? currentSession, finalMs);
      return;
    }

    const engine = recorder;
    const finish = finishWrites;
    if (!engine || !finish) return;
    if (engine instanceof NativeAudioRecorder) {
      await engine.stop();
    } else {
      await new Promise<void>((resolve) => {
        engine.onStop = resolve;
        engine.stop();
      });
    }
    const finalMs = engine.getElapsedMs();
    const latest = await finish(currentSession);
    if (recorder === engine) {
      recorder = null;
      finishWrites = null;
    }
    await _finalizeStop(latest, finalMs);
  },

  async mockUpload(sessionId?: string): Promise<void> {
    const { currentSession } = get(recorderStore);
    const targetId = sessionId ?? currentSession?.local_session_id;
    if (!targetId) return;

    transition('mock_uploading');

    const session = await offlineStorage.getSession(targetId);
    if (!session) { transition('stopped_local'); return; }

    // Resume a previous, partially completed flush (backend session + device already
    // exist): skip creation and already-uploaded chunks, and only finish what is left
    // (typically POST /stop that timed out although the server completed it).
    const resumable = !!(session.knowledge_session_id && session.device_id && session.metadata?.recorded_offline);

    let step = 'create session';
    try {
      const knowledge_intent = session.session_type === 'expert_interview'
        ? 'collect_knowledge' as const
        : 'personal_note' as const;

      // Offline flush — create session + Room atomically via startNow (recording state implied).
      // Do NOT call startKnowledgeSession() after this — startNow already sets status=recording.
      const created = resumable
        ? { id: session.knowledge_session_id!, room_id: session.room_id ?? null }
        : await startNowKnowledgeSession({
        title: session.title,
        session_type: (session.session_type === 'free_recording' ? 'voice_note' : session.session_type) as import('./knowledgeSessionApi').KnowledgeSessionType,
        subject: session.subject || null,
        agenda: session.agenda || null,
        location_label: session.location_label,
        participants: toParticipantPayload(session.participants),
        knowledge_intent,
        target_type: 'inbox',
        thread_id: session.thread_id ?? null,
        request_id: session.local_session_id,  // idempotency key: retrying a failed sync must not duplicate
        metadata_json: {
          ...session.metadata,
          capture_routing: {
            knowledge_intent,
            target_type: 'inbox',
            target_corpus_id: null,
            thread_id: session.thread_id ?? null,
          },
          sync_surface: 'offline_flush',
        },
      });

      step = 'register device';
      const device = resumable
        ? { id: session.device_id! }
        : await registerKnowledgeSessionDevice(created.id, buildDevicePayload());

      const withBackendContext: LocalKnowledgeSession = {
        ...session,
        knowledge_session_id: created.id,
        room_id: created.room_id ?? null,
        device_id: device.id,
        mode: 'online',
      };
      await offlineStorage.saveSession(withBackendContext);
      if (!resumable) await attachRelatedThreads(created.id, session.related_thread_ids);
      // The backend session now exists: attachments added while "local only" can leave
      // with their real session id, in parallel with the audio chunks below.
      void attachmentsQueueCall((q) => q.kick());

      const chunks = await offlineStorage.getChunksMeta(targetId);
      const now    = new Date().toISOString();

      for (const chunk of chunks) {
        // Skip backup_only chunks — audio already sent via WebSocket, not for /audio-chunks.
        if (chunk.status === 'backup_only' || chunk.status === 'uploaded') continue;

        step = `upload chunk ${chunk.chunk_index}`;
        const blob = await offlineStorage.getChunkBlob(chunk.local_chunk_id);
        if (blob) {
          await uploadAudioChunk({
            knowledge_session_id: created.id,
            device_id: device.id,
            local_session_id: chunk.local_session_id,
            chunk_index: chunk.chunk_index,
            start_ms: chunk.start_ms,
            end_ms: chunk.end_ms,
            mime_type: chunk.mime_type,
            size_bytes: chunk.size_bytes,
            blob,
          });
        }
        await offlineStorage.updateChunkStatus(chunk.local_chunk_id, 'uploaded', now);
      }

      step = 'stop session';
      // device-level stop (not the deprecated meeting-level /stop): a plain status
      // write that queues finalization in the background instead of awaiting the
      // whole pipeline inline, so it no longer blocks on transcription/staff-agent/
      // minutes-doc generation. Retry + 409-tolerance: _stopWithRetry() above.
      await _stopWithRetry(() => stopRecordingDevice(created.id, device.id));

      const syncedSession: LocalKnowledgeSession = {
        ...withBackendContext,
        status:            'synced',
        remote_session_id: created.id,
        mode:              'online',
        metadata:          { ...withBackendContext.metadata, backend_stopped: true },
      };
      await offlineStorage.saveSession(syncedSession);

      update((s) => ({
        ...s,
        state:          'synced',
        currentSession: syncedSession,
        chunks:         s.chunks.map((c) =>
          c.local_session_id === targetId
            ? { ...c, status: 'uploaded', uploaded_at: now }
            : c
        ),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(`Sync failed at "${step}": ${msg}`);
    }
  },

  /**
   * Sweep local sessions and sync whatever is pending, with no user action —
   * triggered on backend access recovery (network back online, app foreground
   * resume, sign-in just completed). Local-first recording must keep working
   * with no account at all; this exists for the ADDITIONAL case of a
   * signed-in user whose sessions queued up while offline. Never runs for an
   * anonymous user (no account == nothing to sync to, by design) and never
   * runs with no network.
   *
   * Sequential, one session at a time — mockUpload() already is (register
   * device, upload chunks, stop), and the backend-DB-pool-saturation history
   * in this file's recent commits is reason enough not to fire several of
   * those concurrently just because more than one session is pending.
   *
   * The session currently open for live recording is deliberately excluded,
   * even if its status happens to be one mockUpload() would otherwise accept
   * (e.g. 'paused') — this sweeps sessions sitting idle in storage, never one
   * actively being captured right now.
   */
  /**
   * Ask the server about 'stopped_local' records it may already have ended and mark those synced (no audio is
   * re-sent). Triggered at launch, on foreground / reconnection (via autoSyncPending) and when Sessions opens.
   * Resolves to how many records changed. Single-flight; a no-op when signed out or offline.
   */
  reconcileWithServer(): Promise<number> {
    if (_reconciling) return _reconciling;
    if (!isAuthenticated() || !get(recorderStore).isOnline) return Promise.resolve(0);
    _reconciling = (async () => {
      try {
        const { currentSession, state } = get(recorderStore);
        const liveStates = new Set<RecorderState>(['creating_local_session', 'recording_offline', 'paused', 'stopping', 'mock_uploading']);
        const activeId = liveStates.has(state) ? currentSession?.local_session_id : undefined;
        return (await _reconcileSessions(await offlineStorage.getAllSessions(), activeId)).size;
      } finally {
        _reconciling = null;
      }
    })();
    return _reconciling;
  },

  async autoSyncPending(): Promise<void> {
    if (_autoSyncing) return;
    if (!isAuthenticated()) return;
    if (!get(recorderStore).isOnline) return;

    _autoSyncing = true;
    try {
      const { currentSession, state } = get(recorderStore);
      const liveStates = new Set<RecorderState>([
        'creating_local_session', 'recording_offline', 'paused', 'stopping', 'mock_uploading',
      ]);
      const activeId = liveStates.has(state) ? currentSession?.local_session_id : undefined;

      const all = await offlineStorage.getAllSessions();

      // First ask the server: a record it already ended must not be retried or re-sent (no duplicate).
      const reconciled = await _reconcileSessions(all, activeId);
      const sessions = all.filter((s) => !reconciled.has(s.local_session_id));

      // Stops the server never confirmed (isSessionSyncable() deliberately skips these: they already have a backend session).
      await _retryPendingStops(activeId, sessions);

      for (const session of sessions) {
        if (session.local_session_id === activeId) continue;
        const { chunkCount } = await offlineStorage.getSessionStats(session.local_session_id);
        if (!isSessionSyncable(session, chunkCount)) continue;
        await this.mockUpload(session.local_session_id);
      }
    } finally {
      _autoSyncing = false;
    }
  },

  // ── Misc ──────────────────────────────────────────────────

  clearError() {
    update((s) => ({ ...s, state: s.state === 'error' ? 'idle' : s.state, errorMessage: null }));
  },

  reset() {
    stopTimer();
    pcmCapture?.stop();
    pcmCapture = null;
    liveClient?.close();
    liveClient = null;
    if (localBackupMR && localBackupMR.state !== 'inactive') localBackupMR.stop();
    localBackupMR    = null;
    localBackupBlobs = [];
    finishWrites = null;
    recorder?.release();
    recorder = null;
    set(INITIAL);
  },
};
