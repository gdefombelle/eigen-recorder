// recorderStore — single source of truth for the active recording session.
// Owns the state machine, coordinates audio capture + storage + streaming.
//
// Two recording paths, ONE live-stream transport:
//
//   syncMode='stream' + ksId + devId + online
//     → PcmCapture (AudioWorklet, mono 16 kHz) + LiveStreamClient (WebSocket PCM16)
//     → local backup in parallel with realtime audio streaming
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
import { AudioRecorder } from './audioRecorder';
import { NativeAudioRecorder } from './nativeAudioRecorder';
import { PcmCapture } from './pcmCapture';
import { LiveStreamClient } from './liveStreamClient';
import { StreamBackup } from './streamBackup';
import { offlineStorage } from './offlineStorage';
import { repairSessions } from './sessionRepair';
import { needsUpload, outstandingAudio } from './types';
import { importNativeChunks, restoreNativeAudio } from './nativeChunks';
import { chunkQueue } from './chunkQueue';
import { mockRecorderApi } from './mockRecorderApi';
import { generateLocalId, getBrowserName } from './utils';
import { isNative, isIOS } from '$lib/platform';
import { getAudioEngine } from './audioEngine';
import {
  type StartNowPayload,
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

let streamBackup: StreamBackup | null = null;

let timerInterval: ReturnType<typeof setInterval> | null = null;
let _creating = false; // idempotence guard
let _autoSyncing = false; // guards against overlapping autoSyncPending() sweeps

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
        ...('failedIndexes' in engine && engine.failedIndexes?.length ? { native_failed_indexes: engine.failedIndexes } : {}),
        ...('writeFailed' in engine && engine.writeFailed ? { native_write_failed: true } : {}),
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

  displayStoredChunk(meta);
}

function displayStoredChunk(meta: AudioChunkMetadata) {
  // A late block never writes back a session snapshot or changes another recording.
  update(s => s.currentSession?.local_session_id !== meta.local_session_id ? s : {
    ...s,
    chunks: [...s.chunks, meta].sort((a, b) => a.chunk_index - b.chunk_index),
    totalSizeBytes: s.totalSizeBytes + meta.size_bytes,
  });
}

function audioLost(session: LocalKnowledgeSession) {
  return !!(session.metadata.audio_write_failed || session.metadata.audio_missing);
}

// This predicate is for explicit user gestures. Automatic retries additionally require consent.
export function isSessionSyncable(session: LocalKnowledgeSession, chunkCount: number, missingCount = chunkCount): boolean {
  if (chunkCount <= 0) return false;
  // Even after the last chunk was acknowledged the server stop may still be missing.
  if (session.status === 'stopped_local') return true;
  return !session.metadata.storage_write_failed && !unsavedStops.has(session.local_session_id)
    && ['recording_offline', 'paused', 'mock_uploading', 'error'].includes(session.status)
    && (!session.knowledge_session_id || missingCount > 0 || audioLost(session) || !!session.metadata.replacement_required);
}

// ── Stop-with-retry helper ─────────────────────────────────────
//
// A legacy device stop can report an already acknowledged end after a lost response.
// Structured session_closed / session_cancelled refusals must reach the delivery path.
async function _stopWithRetry(stopFn: () => Promise<void>): Promise<void> {
  let stopErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await stopFn();
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && !e.code
        && e.message === 'This knowledge session is terminal and cannot be changed.') return;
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

type ServerEnd = Awaited<ReturnType<typeof getKnowledgeSessionServerState>>;
type Delivery = { synced: boolean; error?: string };
type DeliveryOptions = { manual?: boolean; stopping?: boolean; server?: ServerEnd; refusal?: ApiError; remoteId?: string };
const inFlight = new Map<string, Promise<Delivery>>();
const unsavedStops = new Map<string, LocalKnowledgeSession>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retrying = false;
let startupRepair: Promise<void> | undefined;

function activeId() {
  const { currentSession, state } = get(recorderStore);
  return ['recording_offline', 'paused', 'stopping', 'creating_local_session'].includes(state)
    ? currentSession?.local_session_id : undefined;
}

function canRetry(s: LocalKnowledgeSession) {
  return s.status === 'stopped_local' && s.metadata.backend_stop_pending === true
    && !s.metadata.send_on_gesture && !s.metadata.replacement_required && !audioLost(s) && !unsavedStops.has(s.local_session_id);
}

function showSession(session: LocalKnowledgeSession, chunks?: AudioChunkMetadata[]) {
  update(s => s.currentSession?.local_session_id !== session.local_session_id ? s : {
    ...s, currentSession: session, chunks: chunks ?? s.chunks,
    totalSizeBytes: chunks?.reduce((sum, c) => sum + c.size_bytes, 0) ?? s.totalSizeBytes,
    state: session.status === 'synced' ? 'synced' : 'stopped_local',
    elapsedMs: session.duration_ms, micLevel: 0, liveStreamState: 'idle', savingStep: null, errorMessage: null,
  });
}

async function _applySynced(id: string, ended?: ServerEnd): Promise<boolean> {
  const stored = await offlineStorage.getSession(id);
  if (!stored || stored.status !== 'stopped_local' || (audioLost(stored) && !stored.metadata.audio_incomplete)
    || stored.metadata.server_partial || stored.metadata.replacement_required) return false;
  const chunks = await offlineStorage.getChunksMeta(id);
  if (chunks.some(c => outstandingAudio(stored, c))) return false;
  if ((stored.metadata.created_from_chunks || stored.metadata.audio_incomplete) && !chunks.some(c => c.status === 'uploaded')) return false;
  const { backend_stop_issue: _issue, audio_missing: _missing, audio_write_failed: _write, ...metadata } = stored.metadata;
  const synced: LocalKnowledgeSession = {
    ...stored, status: 'synced', ended_at: stored.ended_at ?? ended?.ended_at ?? null,
    remote_session_id: stored.knowledge_session_id,
    metadata: {
      ...metadata, backend_stopped: true, backend_stop_pending: false,
      ...(ended ? { reconciled: { at: new Date().toISOString(), server_status: ended.status, server_ended_at: ended.ended_at } } : {}),
    },
  };
  await offlineStorage.saveSession(synced);
  showSession(synced, chunks);
  return true;
}

class MissingAudio extends Error {}

function refusalReason(error: unknown): LocalKnowledgeSession['metadata']['replacement_reason'] {
  if (!(error instanceof ApiError) || error.code === 'active_room_conflict') return;
  if (error.status === 403) return 'forbidden';
  if (error.status === 404) return 'not_found';
  if (error.status !== 409) return;
  if (error.code === 'session_closed') return 'closed';
  if (error.code === 'session_cancelled') return 'cancelled';
  return 'refused';
}

async function canReplaceAutomatically(s: LocalKnowledgeSession, server?: ServerEnd) {
  const state = server ?? await getKnowledgeSessionServerState(s.knowledge_session_id!);
  if (state.status !== 'cancelled' || state.cancel_reason !== 'no_activity_timeout') return false;
  const chunks = await offlineStorage.getChunksMeta(s.local_session_id);
  return chunks.length > 0 && chunks.every(c => needsUpload(c) && !c.uploaded_at);
}

async function recordIssue(id: string, error: unknown, timeout = false) {
  const s = await offlineStorage.getSession(id);
  if (!s || s.status !== 'stopped_local') return;
  const reason = error instanceof Error ? error.message : String(error);
  const issue: BackendStopIssue = {
    kind: timeout ? 'timeout' : get(recorderStore).isOnline ? 'error' : 'offline',
    message: reason, status: error instanceof ApiError ? error.status : null,
    at: new Date().toISOString(),
    attempts: ((s.metadata.backend_stop_issue as BackendStopIssue | undefined)?.attempts ?? 0) + 1,
  };
  let refusal = s.metadata.replacement_reason === 'stream_incomplete' ? s.metadata.replacement_reason : refusalReason(error);
  if (refusal === 'cancelled' && (await offlineStorage.getChunksMeta(id)).some(c => !needsUpload(c) || c.uploaded_at)) {
    refusal = 'partial';
  }
  const failed = {
    ...s, metadata: { ...s.metadata, backend_stop_pending: !refusal, backend_stop_issue: issue,
      ...(refusal ? { replacement_required: true, replacement_reason: refusal } : {}),
      ...(error instanceof MissingAudio ? { audio_missing: true } : {}) },
  };
  await offlineStorage.saveSession(failed);
  showSession(failed);
  if (canRetry(failed)) scheduleRetry();
}

function scheduleRetry(attempt = 0) {
  if (retryTimer || retrying || attempt >= STOP_RETRY_DELAYS_MS.length) return;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    retrying = true;
    try {
      await recorderStore.autoSyncPending();
    } finally {
      retrying = false;
      if ((await offlineStorage.getAllSessions()).some(canRetry)) scheduleRetry(attempt + 1);
    }
  }, STOP_RETRY_DELAYS_MS[attempt]);
}

function offlinePayload(session: LocalKnowledgeSession): StartNowPayload {
  const options = session.capture_options;
  const knowledge_intent = options?.knowledge_intent ??
    (session.session_type === 'expert_interview' ? 'collect_knowledge' : 'personal_note');
  const target_type = options?.target_type ?? 'inbox';
  const { backend_stop_issue: _issue, backend_stop_pending: _pending, replacement_required: _required,
    replacement_reason: _reason, replacement_payload: _body, replaced_session_id: _old, creation_payload: _creation,
    send_on_gesture: _manual, deferred_visit: _visit, server_partial: _partial,
    audio_missing: _missing, audio_write_failed: _write, omitted_chunk_indexes: _omitted,
    native_failed_indexes: _indexes, native_capture: _native, native_write_failed: _disk, ...metadata } = session.metadata;
  return {
    ...options,
    title: session.title,
    session_type: (session.session_type === 'free_recording' ? 'voice_note' : session.session_type) as import('./knowledgeSessionApi').KnowledgeSessionType,
    subject: session.subject || null, agenda: session.agenda || null,
    location_label: session.location_label,
    participants: toParticipantPayload(session.participants),
    knowledge_intent, target_type, thread_id: session.thread_id ?? null,
    request_id: session.local_session_id,
    metadata_json: {
      ...metadata,
      capture_routing: { knowledge_intent, target_type, target_corpus_id: options?.target_corpus_id ?? null, thread_id: session.thread_id ?? null },
      recorded_started_at: session.started_at, recorded_ended_at: session.ended_at, duration_ms: session.duration_ms,
      sync_surface: 'offline_flush',
    },
  };
}

// Do not retain audio in memory during the preflight. If a normal send
// discovers a missing blob it must stop and wait for an informed gesture.
async function localAudio(s: LocalKnowledgeSession, chunk: AudioChunkMetadata) {
  let blob = await offlineStorage.getChunkBlob(chunk.local_chunk_id);
  if (!blob?.size && !s.metadata.stream_capture && isNative() && isIOS()) {
    await importNativeChunks(s.local_session_id, { index: chunk.chunk_index, restoreMissing: true })
      .catch(() => undefined);
    blob = await offlineStorage.getChunkBlob(chunk.local_chunk_id);
  }
  return blob?.size ? blob : undefined;
}

async function selectRemainingAudio(s: LocalKnowledgeSession, replace: boolean) {
  const omitted: number[] = [];
  let available = false;
  for (const chunk of await offlineStorage.getChunksMeta(s.local_session_id)) {
    if (!replace && chunk.status === 'uploaded') available = true;
    else if (replace || needsUpload(chunk)) {
      if (await localAudio(s, chunk)) available = true;
      else omitted.push(chunk.chunk_index);
    }
  }
  if (!available) throw new MissingAudio('No local audio to send');
  const remaining = { ...s, metadata: { ...s.metadata, audio_incomplete: true, omitted_chunk_indexes: omitted } };
  await offlineStorage.saveSession(remaining);
  return remaining;
}

async function prepareDelivery(session: LocalKnowledgeSession, needsDevice: boolean, replace = false) {
  let s = session;
  const created = !s.knowledge_session_id || replace;
  if (created) {
    const id = s.local_session_id;
    const previous = s.knowledge_session_id;
    const source = await offlineStorage.getChunksMeta(id);
    const sending = source.filter(c => replace || needsUpload(c));
    if (!sending.length) throw new MissingAudio('No local audio to send');
    if (!s.metadata.audio_incomplete) {
      for (const c of sending) {
        if (!await localAudio(s, c)) throw new MissingAudio('Missing local audio');
      }
    }
    // Read the E1 replacement snapshot too. Neither a lost response nor an
    // edit between attempts may change the request associated with this key.
    const { creation_payload, replacement_payload, replacement_required, replacement_reason, ...metadata } = s.metadata;
    const body = creation_payload ?? replacement_payload ?? JSON.stringify(offlinePayload(s));
    const key = previous ? id + ':replace:' + previous : id + ':create';
    s = { ...s, metadata: { ...metadata, backend_stop_pending: true, creation_payload: body } };
    await offlineStorage.saveSession(s);
    const remote = await startNowKnowledgeSession(JSON.parse(body) as StartNowPayload, key);
    const { server_partial: _partial, stream_capture: _stream, ...uploadedMetadata } = metadata;
    s = { ...s, knowledge_session_id: remote.id, room_id: remote.room_id ?? null, mode: 'online',
      remote_session_id: null, device_id: null,
      metadata: { ...uploadedMetadata, created_from_chunks: true, backend_stop_pending: true, ...(previous ? { replaced_session_id: previous } : {}) } };
    if (replace) {
      await offlineStorage.saveReplacement(s);
      void attachmentsQueueCall(q => q.requeueForReplacement(id));
    } else {
      await offlineStorage.saveSession(s);
    }
    await attachRelatedThreads(remote.id, s.related_thread_ids);
  }
  if (!s.device_id && (created || needsDevice)) {
    const device = await registerKnowledgeSessionDevice(s.knowledge_session_id!, buildDevicePayload());
    s = { ...s, device_id: device.id };
    await offlineStorage.saveSession(s);
  }
  if (created && !replace) void attachmentsQueueCall(q => q.kick());
  return s;
}

async function sendMissing(session: LocalKnowledgeSession) {
  const id = session.local_session_id;
  const chunks = await offlineStorage.getChunksMeta(id);
  for (const chunk of chunks.filter(c => outstandingAudio(session, c)).sort((a, b) => a.chunk_index - b.chunk_index)) {
    const blob = await localAudio(session, chunk);
    if (!blob) throw new MissingAudio('Missing local audio');
    if (!get(recorderStore).isOnline) throw new Error('Offline');
    await uploadAudioChunk({
      knowledge_session_id: session.knowledge_session_id!, device_id: session.device_id!,
      local_session_id: id, chunk_index: chunk.chunk_index, start_ms: chunk.start_ms,
      end_ms: chunk.end_ms, mime_type: chunk.mime_type, size_bytes: chunk.size_bytes, blob,
    });
    const at = new Date().toISOString();
    await offlineStorage.updateChunkStatus(chunk.local_chunk_id, 'uploaded', at);
    update(s => s.currentSession?.local_session_id !== id ? s : {
      ...s, chunks: s.chunks.map(c => c.local_chunk_id === chunk.local_chunk_id
        ? { ...c, status: 'uploaded' as const, uploaded_at: at } : c),
    });
  }
  if ((await offlineStorage.getChunksMeta(id)).some(c => outstandingAudio(session, c))) throw new Error('Incomplete audio');
}

// Keep the lock until the actual work is done. Only the wait for the UI is bounded.
function deliver(id: string, options: DeliveryOptions = {}): Promise<Delivery> {
  const running = inFlight.get(id);
  if (running) return running;
  let timeoutWrite: Promise<void> | undefined;
  let timer!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<Delivery>(resolve => {
    timer = setTimeout(() => {
      const error = 'No answer from the server after 45 s';
      timeoutWrite = recordIssue(id, new Error(error), true);
      void timeoutWrite.catch(() => {}).then(() => resolve({ synced: false, error }));
    }, BACKEND_STOP_DEADLINE_MS);
  });
  const work = (async (): Promise<Delivery> => {
    let step = 'create session';
    try {
      await startupRepair;
      let s = await offlineStorage.getSession(id);
      if (!s || s.status === 'synced' || s.status === 'mock_synced') return { synced: !!s };
      if (options.stopping && s.metadata.replacement_reason === 'stream_incomplete') {
        step = 'stop session';
        await _stopSessionBackend(s, s.knowledge_session_id!, 'stream');
        clearTimeout(timer);
        await timeoutWrite;
        showSession(s);
        return { synced: false };
      }
      if (unsavedStops.has(id) || (!options.manual && s.metadata.send_on_gesture) || (!options.stopping && activeId() === id)) {
        return { synced: false };
      }
      if (options.manual && s.metadata.send_on_gesture) {
        // Persist consent before any network call, even a first attempt made offline.
        const { send_on_gesture, ...metadata } = s.metadata;
        const accepted = { ...s, metadata: { ...metadata, backend_stop_pending: true } };
        try {
          await offlineStorage.saveSession(accepted);
        } catch {
          holdStop(accepted);
          return { synced: false };
        }
        s = accepted;
      }
      if (options.manual && !get(recorderStore).isOnline) {
        await recordIssue(id, new Error('Offline'));
        return { synced: false };
      }
      if (audioLost(s)) {
        if (!options.manual) return { synced: false };
        s = await tryRestore(s);
      }
      // A late preflight response for the old id cannot affect its replacement.
      if (options.remoteId && options.remoteId !== s.knowledge_session_id) return { synced: false };
      const missing = (await offlineStorage.getChunksMeta(id)).some(needsUpload);
      let ended = options.server && isEndedOnServer(options.server) ? options.server : undefined;
      let refusal = options.refusal;
      if (options.server?.status === 'cancelled') refusal = new ApiError(409, 'Session cancelled', false, 'session_cancelled');
      if (options.server?.status === 'closed' && (missing || s.metadata.stream_capture)) refusal = new ApiError(409, 'Session closed', false, 'session_closed');
      if (s.knowledge_session_id && !options.manual && !canRetry(s)) {
        if (refusal && missing && !s.metadata.replacement_required) throw refusal;
        return { synced: !!ended && !missing && await _applySynced(id, ended) };
      }

      let replace = !!s.knowledge_session_id && !!(s.metadata.creation_payload || s.metadata.replacement_payload || s.metadata.replacement_required);
      // At most one replacement per delivery. Any further refusal needs a new gesture.
      for (;;) {
        try {
          if (refusal && !replace) throw refusal;
          step = 'create session';
          const source = audioLost(s) ? await selectRemainingAudio(s, replace) : s;
          const session = await prepareDelivery(source, missing, replace);
          step = 'upload audio';
          await sendMissing(session);
          if (!ended) {
            step = 'stop session';
            update(st => st.currentSession?.local_session_id === id && st.state === 'stopping'
              ? { ...st, savingStep: 'finalizing' } : st);
            if (!get(recorderStore).isOnline) throw new Error('Offline');
            await _stopSessionBackend(session, session.knowledge_session_id!, 'stream');
          }
          break;
        } catch (error) {
          if (replace || !s.knowledge_session_id || refusalReason(error) !== 'cancelled'
            || !await canReplaceAutomatically(s, options.server)) throw error;
          replace = true;
          ended = undefined;
        }
      }
      clearTimeout(timer);
      await timeoutWrite;
      if (!await _applySynced(id, ended)) throw new Error('Incomplete audio');
      return { synced: true };
    } catch (error) {
      clearTimeout(timer);
      await timeoutWrite;
      await recordIssue(id, error);
      if (step === 'stop session' && error instanceof Error) {
        update(st => st.currentSession?.local_session_id === id
          ? { ...st, errorMessage: 'Backend stop failed: ' + error.message } : st);
      }
      return { synced: false, error: 'Sync failed at "' + step + '": ' + (error instanceof Error ? error.message : String(error)) };
    }
  })().finally(() => { clearTimeout(timer); inFlight.delete(id); });
  const bounded = Promise.race([work, deadline]);
  inFlight.set(id, bounded);
  return bounded;
}

const _lastReconcileAt = new Map<string, number>();
let _reconciling: Promise<number> | null = null;

async function _reconcileSessions(sessions: LocalKnowledgeSession[], attempted = new Set<string>()): Promise<number> {
  let changed = 0;
  const now = Date.now();
  const candidates = sessions.filter(s => s.status === 'stopped_local' && s.knowledge_session_id
    && !audioLost(s) && !unsavedStops.has(s.local_session_id)
    && !s.metadata.send_on_gesture && !s.metadata.replacement_required && !s.metadata.replacement_payload && !s.metadata.creation_payload
    && s.local_session_id !== activeId() && !inFlight.has(s.local_session_id)
    && now - (_lastReconcileAt.get(s.local_session_id) ?? -Infinity) >= RECONCILE_MIN_INTERVAL_MS)
    .slice(0, RECONCILE_MAX_SESSIONS);

  let next = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const session = candidates[next++];
      const id = session.local_session_id;
      _lastReconcileAt.set(id, Date.now());
      const remoteId = session.knowledge_session_id!;
      let server: ServerEnd | undefined;
      let refusal: ApiError | undefined;
      try {
        server = await getKnowledgeSessionServerState(remoteId);
        if (server.status !== 'cancelled' && !isEndedOnServer(server)) continue;
      } catch (error) {
        if (!(error instanceof ApiError) || !refusalReason(error)) continue;
        refusal = error;
      }
      attempted.add(id);
      if ((await deliver(id, { server, refusal, remoteId })).synced) changed++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(RECONCILE_CONCURRENCY, candidates.length) }, worker));
  return changed;
}

// The native directory and IndexedDB fail independently. Do not retry an
// upload until the disk copy accounts for the complete recording again.
const restoring = new Map<string, Promise<LocalKnowledgeSession>>();
function tryRestore(session: LocalKnowledgeSession) {
  const id = session.local_session_id;
  if (!audioLost(session) || session.metadata.stream_capture || !isNative() || !isIOS()) return Promise.resolve(session);
  const running = restoring.get(id);
  if (running) return running;
  const work = (async () => {
    const restored = await restoreNativeAudio(session);
    if (restored !== session) await offlineStorage.saveSession(restored);
    showSession(restored, await offlineStorage.getChunksMeta(id));
    return restored;
  })().catch(() => session).finally(() => restoring.delete(id));
  restoring.set(id, work);
  return work;
}

function holdStop(stopped: LocalKnowledgeSession) {
  const visible = { ...stopped, metadata: { ...stopped.metadata, storage_write_failed: true } };
  unsavedStops.set(stopped.local_session_id, visible);
  showSession(visible);
}

let savingStops: Promise<void> | undefined;
function retryUnsavedStops() {
  if (savingStops) return savingStops;
  savingStops = (async () => {
    for (const [id, session] of unsavedStops) {
      try {
        // Deleting a session while storage was full must not resurrect it.
        if (await offlineStorage.getSession(id)) {
          const { storage_write_failed, ...metadata } = session.metadata;
          const saved = { ...session, metadata };
          await offlineStorage.saveSession(saved);
          unsavedStops.delete(id);
          showSession(saved);
        } else unsavedStops.delete(id);
      } catch {
        // Keep the warning and retry on the next foreground event.
      }
    }
  })().finally(() => { savingStops = undefined; });
  return savingStops;
}

async function _finalizeStop(session: LocalKnowledgeSession, finalMs: number): Promise<void> {
  const { syncMode, isOnline } = get(recorderStore);
  const id = session.local_session_id;
  const partial = session.metadata.replacement_reason === 'stream_incomplete';
  const pending = !partial && (!!session.knowledge_session_id || (session.metadata.deferred_visit === true && isAuthenticated()))
    && syncMode !== 'local' && !session.metadata.send_on_gesture;
  let stopped: LocalKnowledgeSession = {
    ...session, status: 'stopped_local', ended_at: new Date().toISOString(), duration_ms: finalMs,
    metadata: { ...session.metadata, backend_stopped: false, backend_stop_pending: pending },
  };
  // Persist the finished local recording before the first network call, even when online.
  if (audioLost(stopped) && !partial && isNative() && isIOS()) {
    stopped = await restoreNativeAudio(stopped).catch(() => stopped);
    const chunks = await offlineStorage.getChunksMeta(id);
    update(s => s.currentSession?.local_session_id === id ? { ...s, chunks,
      totalSizeBytes: chunks.reduce((sum, c) => sum + c.size_bytes, 0) } : s);
  }
  try {
    await offlineStorage.saveSession(stopped);
  } catch {
    holdStop(stopped);
    return;
  }
  if (partial && isOnline && stopped.knowledge_session_id) {
    await deliver(id, { stopping: true });
    return;
  }
  if (!pending || audioLost(stopped)) { showSession(stopped); return; }
  if (!isOnline) { await recordIssue(id, new Error('Offline')); return; }
  update(s => s.currentSession?.local_session_id === id ? { ...s, savingStep: 'uploading' } : s);
  await deliver(id, { stopping: true });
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

  init(): Promise<void> {
    if (startupRepair) return startupRepair;
    startupRepair = repairSessions(id => id === activeId() || inFlight.has(id))
      .catch(error => console.warn('[Recorder] Session repair failed', error));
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
        void retryUnsavedStops().then(() => recorderStore.autoSyncPending());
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
        if (!activeId() && get(recorderStore).state !== 'ready') update((s) => ({ ...s, syncMode: user ? 'stream' : 'local' }));
        // Covers both "just signed in" and the initial call every Svelte
        // store subscription fires immediately with the current value — so
        // an already-authenticated, already-online launch sweeps once here
        // with no separate "check at startup" path needed.
        if (user) void recorderStore.autoSyncPending();
      });
    }
    return startupRepair;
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
      const deferredVisit = !params.knowledge_session_id && (!!params.visit || params.session_type === 'field_visit');
      const shouldSync = authed && online && !deferredVisit;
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

      // Recorder geolocation is the source of truth at Start time — it always
      // wins over any location previously entered in the app for a planned session.
      const geoLat   = params.geo_lat ?? null;
      const geoLng   = params.geo_lng ?? null;
      const surface  = params.recorder_surface
        ?? (params.knowledge_session_id ? 'existing_session_form'
            : params.session_type === 'voice_note' ? 'record_now' : 'new_session_form');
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
            ?? (params.session_type === 'voice_note'
              ? 'personal_note' : params.project_id ? 'operate_project' : 'undecided'),
          target_type: params.target_type
            ?? (params.target_corpus_id ? 'corpus' : params.project_id ? 'project' : 'inbox'),
          target_corpus_id: params.target_corpus_id ?? null,
          thread_id: params.thread_id ?? null,
        },
        location_source:  geoLat !== null && geoLng !== null ? 'recorder_geolocation'
                          : params.location_label ? 'manual_entry' : 'unavailable',
      };
      const draft: LocalKnowledgeSession = {
        capture_options: {
          geo_lat: geoLat, geo_lng: geoLng, interaction_subtype: params.interaction_subtype ?? null,
          business_context: params.business_context ?? null, workspace_id: params.workspace_id ?? null,
          project_id: params.project_id ?? null, target_corpus_id: params.target_corpus_id ?? null,
          knowledge_intent: metadataJson.capture_routing.knowledge_intent,
          target_type: metadataJson.capture_routing.target_type,
        },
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
          ...metadataJson,
          ...(deferredVisit ? { deferred_visit: true } : {}),
          recorded_offline: !shouldSync,
          device_name:      navigator?.platform ?? 'unknown',
          browser:          getBrowserName(),
        },
      };

      await offlineStorage.saveSession(draft);

      if (shouldSync) {
        let knowledgeSessionId = params.knowledge_session_id ?? null;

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
              metadata: draft.metadata,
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
              metadata: draft.metadata,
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
      transition('ready', { currentSession: ready,
        ...(deferredVisit ? { syncMode: getUser() ? 'stream' : 'local' } : {}),
        chunks: [], elapsedMs: 0, totalSizeBytes: 0, voiceProcessingEnabled: defaultVoiceProcessing });
      return ready.local_session_id;

    } finally {
      _creating = false;
    }
  },

  async loadSession(localSessionId: string): Promise<void> {
    await startupRepair;
    let session = unsavedStops.get(localSessionId) ?? await offlineStorage.getSession(localSessionId);
    if (!session) throw new Error(`Session not found: ${localSessionId}`);

    if (session.status === 'stopped_local' && !inFlight.has(localSessionId) && !unsavedStops.has(localSessionId)) {
      session = await tryRestore(session);
    }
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
    const { currentSession, state, chunkDurationMs: configuredMs, syncMode, isOnline, voiceProcessingEnabled } = get(recorderStore);
    if (!currentSession) return;
    if (state !== 'ready') return;

    const chunkDurationMs = currentSession.metadata.deferred_visit ? 30_000 : configuredMs;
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

      client.onFatal = () => update(s => ({ ...s, liveStreamState: 'failed' }));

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
      streamBackup = new StreamBackup(currentSession.local_session_id, () => capture.getElapsedMs(), displayStoredChunk);
      streamBackup.start(capture.amplifiedStream);

      const now = new Date().toISOString();
      const updatedSession: LocalKnowledgeSession = {
        ...currentSession,
        started_at: currentSession.started_at ?? now,
        metadata: { ...currentSession.metadata, stream_capture: true, mime_type: streamBackup.mimeType },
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
      native.onStored = displayStoredChunk;
      native.onInterrupted = () => {
        if (get(recorderStore).state !== 'recording_offline') return;
        stopTimer();
        update((s) => ({ ...s, state: 'paused', elapsedMs: native.getElapsedMs(), micLevel: 0, wasInterrupted: true }));
      };
      native.onAutoResumed = () => {
        if (get(recorderStore).state !== 'paused' || !get(recorderStore).wasInterrupted) return;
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
      metadata: {
        ...currentSession.metadata,
        ...(useNativeEngine ? { native_capture: true } : {}),
        chunk_duration_ms: chunkDurationMs,
        ...(currentSession.metadata.deferred_visit && syncMode === 'local' && getUser() ? { send_on_gesture: true } : {}),
      },
      status:     'recording_offline',
    };
    await offlineStorage.saveSession(updatedSession);

    transition('recording_offline', { currentSession: updatedSession });
    startTimer();
  },

  async pauseRecording(): Promise<void> {
    const { state, wasInterrupted } = get(recorderStore);
    if (state !== 'recording_offline' && !(state === 'paused' && wasInterrupted)) return;

    if (pcmCapture) {
      // Request the last fragment before tearing down the stream it belongs to.
      const flushed = streamBackup?.finish();
      await pcmCapture.pause();
      await flushed;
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
      streamBackup?.start(pcmCapture.amplifiedStream);
    } else {
      try {
        await recorder?.resume();
      } catch (e) {
        // A refused tap during automatic recovery must leave Stop and the
        // upcoming recordingResumed event available on the interrupted screen.
        if (get(recorderStore).wasInterrupted) return;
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

      const backup = streamBackup;
      const flushed = backup?.finish();
      pcmCapture.stop();
      pcmCapture = null;
      const client = liveClient;
      const [complete] = await Promise.all([client.commitAndClose().catch(() => false), flushed]);
      liveClient = null;
      streamBackup = null;
      const metadata = { ...currentSession.metadata };
      if (!complete) {
        metadata.server_partial = true;
        metadata.dropped_frames = client.droppedFrames;
        metadata.replacement_required = true;
        metadata.replacement_reason = 'stream_incomplete';
        if (backup?.failed || !(await offlineStorage.getChunksMeta(currentSession.local_session_id)).length) {
          metadata.audio_write_failed = true;
        }
      }
      await _finalizeStop({ ...currentSession, metadata }, finalMs);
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

  async mockUpload(sessionId?: string): Promise<boolean> {
    const id = sessionId ?? get(recorderStore).currentSession?.local_session_id;
    if (!id || id === activeId()) return false;
    if (unsavedStops.has(id)) {
      await retryUnsavedStops();
      if (unsavedStops.has(id)) return false;
    }
    const displayed = get(recorderStore).currentSession;
    if (displayed?.local_session_id === id) transition('mock_uploading');
    const result = await deliver(id, { manual: true });
    if (!get(recorderStore).currentSession) {
      if (result.synced) transition('synced', { currentSession: await offlineStorage.getSession(id) ?? null });
      else if (result.error) setError(result.error);
    }
    return result.synced;
  },

  reconcileWithServer(): Promise<number> {
    if (_reconciling) return _reconciling;
    if (!isAuthenticated() || !get(recorderStore).isOnline) return Promise.resolve(0);
    _reconciling = Promise.resolve(startupRepair).then(() => offlineStorage.getAllSessions()).then(all => _reconcileSessions(all))
      .finally(() => { _reconciling = null; });
    return _reconciling;
  },

  async autoSyncPending(): Promise<void> {
    if (_autoSyncing || !isAuthenticated() || !get(recorderStore).isOnline) return;
    _autoSyncing = true;
    try {
      await startupRepair;
      const all = await offlineStorage.getAllSessions();
      const attempted = new Set<string>();
      for (const [i, s] of all.entries()) {
        const id = s.local_session_id;
        if (s.status === 'stopped_local' && audioLost(s) && id !== activeId() && !inFlight.has(id) && !unsavedStops.has(id)) {
          all[i] = await tryRestore(s);
        }
      }
      await _reconcileSessions(all, attempted);
      for (const s of all) {
        const id = s.local_session_id;
        if (audioLost(s) || unsavedStops.has(id) || id === activeId() || attempted.has(id) || inFlight.has(id) || s.metadata.send_on_gesture || s.metadata.replacement_required) continue;
        if (s.knowledge_session_id) {
          if (!canRetry(s)) continue;
        } else if (!isSessionSyncable(s, (await offlineStorage.getSessionStats(id)).chunkCount)) continue;
        await deliver(id);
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
    void streamBackup?.finish();
    streamBackup = null;
    finishWrites = null;
    recorder?.release();
    recorder = null;
    set(INITIAL);
  },
};
