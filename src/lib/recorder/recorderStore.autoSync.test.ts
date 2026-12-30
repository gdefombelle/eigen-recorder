/**
 * Tests for recorderStore.autoSyncPending() — automatic background sync of
 * pending local sessions once backend access is recovered (network back
 * online, app foreground resume, or sign-in just completed), with no user
 * action. Local-first recording must keep working fully with no account at
 * all; this is strictly additive for a signed-in user whose sessions queued
 * up while offline — never forces sync, never forces sign-in.
 *
 * Deliberately does NOT call recorderStore.init() or dispatch window
 * 'online'/'offline' events: init() registers global listeners with no
 * guard against being called twice, and those listeners themselves call
 * autoSyncPending() — doing both in the same test file would mean every
 * test leaks a listener into the next and risks an un-awaited background
 * sweep racing the test's own explicit call. Each test instead loads a
 * fresh module copy (same pattern as offlineStorage.test.ts) with
 * navigator.onLine stubbed before import, so the gate under test is set via
 * the store's actual INITIAL state rather than through init()'s wiring.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import type { LocalKnowledgeSession, AudioChunkMetadata, CreateSessionParams } from './types';

const mockGetAllSessions    = vi.fn();
const mockGetSessionStats   = vi.fn();
const mockGetSession        = vi.fn();
const mockGetChunksMeta     = vi.fn();
const mockGetChunkBlob      = vi.fn();
const mockSaveSession       = vi.fn().mockResolvedValue(undefined);
const mockUpdateChunkStatus = vi.fn().mockResolvedValue(undefined);
vi.mock('./offlineStorage', () => ({
  offlineStorage: {
    getAllSessions:       (...a: unknown[]) => mockGetAllSessions(...a),
    getSessionStats:      (...a: unknown[]) => mockGetSessionStats(...a),
    getSession:           (...a: unknown[]) => mockGetSession(...a),
    getChunksMeta:        (...a: unknown[]) => mockGetChunksMeta(...a),
    getChunkBlob:         (...a: unknown[]) => mockGetChunkBlob(...a),
    saveSession:          (...a: unknown[]) => mockSaveSession(...a),
    updateChunkStatus:    (...a: unknown[]) => mockUpdateChunkStatus(...a),
    getTotalStorageBytes: vi.fn().mockResolvedValue(0),
  },
}));

const mockStartNow       = vi.fn();
const mockRegisterDevice = vi.fn();
const mockUploadChunk    = vi.fn().mockResolvedValue(undefined);
const mockStopDevice     = vi.fn().mockResolvedValue(undefined);
vi.mock('./knowledgeSessionApi', () => ({
  startNowKnowledgeSession:          (...a: unknown[]) => mockStartNow(...a),
  syncKnowledgeSessionFromRecorder:  vi.fn(),
  registerKnowledgeSessionDevice:    (...a: unknown[]) => mockRegisterDevice(...a),
  startKnowledgeSession:             vi.fn(),
  attachRelatedThreads:              vi.fn(async () => {}),
  resumeKnowledgeSession:            vi.fn(),
  stopKnowledgeSession:              vi.fn(),
  stopRecordingDevice:               (...a: unknown[]) => mockStopDevice(...a),
  uploadAudioChunk:                  (...a: unknown[]) => mockUploadChunk(...a),
  buildDevicePayload:                vi.fn().mockReturnValue({}),
  toParticipantPayload:              vi.fn().mockReturnValue(undefined),
  audioRecovery:                     vi.fn(),
}));

let _authed = true;
vi.mock('$lib/auth/auth', () => ({
  getUser:         vi.fn().mockReturnValue({ token: 't' }),
  isAuthenticated: () => _authed,
  authStore:       { subscribe: vi.fn() },
}));

const mockAudioRecorderInstance = () => ({
  onChunk: undefined, onError: undefined, onStop: undefined,
  start:          vi.fn().mockResolvedValue(undefined),
  pause:          vi.fn(), resume: vi.fn(), stop: vi.fn(),
  getElapsedMs:   vi.fn().mockReturnValue(0),
  getMicLevel:    vi.fn().mockReturnValue(0),
  state:          'recording',
});
vi.mock('./audioRecorder', () => ({
  AudioRecorder: vi.fn().mockImplementation(mockAudioRecorderInstance),
  getSupportedMimeType: vi.fn().mockReturnValue('audio/webm'),
}));
vi.mock('./nativeAudioRecorder', () => ({ NativeAudioRecorder: vi.fn() }));
vi.mock('./pcmCapture', () => ({ PcmCapture: vi.fn() }));
vi.mock('./liveStreamClient', () => ({ LiveStreamClient: vi.fn() }));
vi.mock('./chunkQueue', () => ({ chunkQueue: { init: vi.fn() } }));
const mockAttachmentKick = vi.fn();
vi.mock('./attachments/attachmentQueue', () => ({ attachmentQueue: { kick: (...a: unknown[]) => mockAttachmentKick(...a), start: vi.fn() } }));
vi.mock('./mockRecorderApi', () => ({ mockRecorderApi: {} }));
vi.mock('./audioEngine', () => ({ getAudioEngine: vi.fn() }));
vi.mock('$lib/platform', () => ({ isNative: () => false }));

function makeSession(overrides: Partial<LocalKnowledgeSession> = {}): LocalKnowledgeSession {
  return {
    local_session_id:     overrides.local_session_id ?? 'local-1',
    remote_session_id:    null,
    knowledge_session_id: null,
    room_id:              null,
    device_id:            null,
    title:                'Note',
    session_type:         'voice_note',
    mode:                 'offline',
    subject:              '',
    agenda:               '',
    participants:         [],
    location_label:       null,
    created_at:           '2026-01-01T00:00:00Z',
    started_at:           '2026-01-01T00:00:00Z',
    ended_at:             '2026-01-01T00:05:00Z',
    duration_ms:          300_000,
    status:               'stopped_local',
    metadata:             { recorded_offline: true, device_name: 'iPhone' },
    ...overrides,
  };
}

function makeChunk(sessionId: string): AudioChunkMetadata {
  return {
    local_chunk_id: `chunk-${sessionId}`, local_session_id: sessionId,
    chunk_index: 0, start_ms: 0, end_ms: 5000, mime_type: 'audio/webm',
    size_bytes: 1000, saved_at: '2026-01-01T00:00:00Z', uploaded_at: null, status: 'saved',
  };
}

/** Fresh module copy with navigator.onLine stubbed BEFORE import, so the
 *  store's INITIAL isOnline reflects it — no init(), no window events. */
async function loadStore(online: boolean) {
  vi.resetModules();
  vi.stubGlobal('navigator', { onLine: online, platform: 'test', userAgent: 'vitest' });
  const mod = await import('./recorderStore');
  return mod.recorderStore;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Reads after a write must reflect the persisted session and each acknowledgement.
  mockSaveSession.mockImplementation(async (session: LocalKnowledgeSession) => {
    mockGetSession.mockResolvedValue(structuredClone(session));
  });
  mockUpdateChunkStatus.mockImplementation(async (id: string, status: string) => {
    const saved = await mockGetChunksMeta(mockGetChunksMeta.mock.lastCall?.[0]);
    mockGetChunksMeta.mockResolvedValue(saved.map((c: AudioChunkMetadata) =>
      c.local_chunk_id === id ? { ...c, status } : c));
  });
  _authed = true;
  mockGetChunkBlob.mockResolvedValue(new Blob(['x']));
  mockStartNow.mockResolvedValue({ id: 'ks-new', room_id: 'room-new' });
  mockRegisterDevice.mockResolvedValue({ id: 'dev-new' });
});

describe('PyTune visit metadata', () => {
  const params: CreateSessionParams = {
    title: 'Visite', session_type: 'field_visit', subject: '', agenda: '',
    participants: [], location_label: null, knowledge_session_id: null,
  };
  const id = '1c2fdf70-dca7-484a-a204-9ce72f230c12';

  it('saves only the visit reference and defers creation even online', async () => {
    const store = await loadStore(true);
    const visit = { id, piano: 123, title: 'Visite', participants: ['Alice'] };
    await store.createSession({ ...params, visit });

    const expected = { source: 'pytune', id, piano: 123 };
    expect(mockSaveSession.mock.calls[0][0].metadata.external_visit).toStrictEqual(expected);
    expect(mockStartNow).not.toHaveBeenCalled();
    expect(get(store).currentSession?.metadata.external_visit).toStrictEqual(expected);
  });

  it('saves an offline visit without a piano number when unknown', async () => {
    const store = await loadStore(false);
    await store.createSession({ ...params, visit: { id } });

    expect(mockStartNow).not.toHaveBeenCalled();
    const expected = { source: 'pytune', id };
    expect(mockSaveSession.mock.calls[0][0].metadata.external_visit).toStrictEqual(expected);
    expect(get(store).currentSession?.metadata.external_visit).toStrictEqual(expected);
  });

  it('keeps ordinary sessions free of visit metadata', async () => {
    const store = await loadStore(true);
    await store.createSession({ ...params, session_type: 'meeting' });

    expect(mockSaveSession.mock.calls[0][0].metadata).not.toHaveProperty('external_visit');
    expect(mockStartNow.mock.calls[0][0].metadata_json).not.toHaveProperty('external_visit');
    expect(get(store).currentSession?.metadata).not.toHaveProperty('external_visit');
  });
});

describe('autoSyncPending — gating', () => {
  it('does nothing for an anonymous user, even online with pending sessions', async () => {
    const store = await loadStore(true);
    _authed = false;
    mockGetAllSessions.mockResolvedValue([makeSession()]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 1, totalBytes: 1000 });

    await store.autoSyncPending();

    expect(mockGetAllSessions).not.toHaveBeenCalled();
    expect(mockStartNow).not.toHaveBeenCalled();
  });

  it('does nothing while offline, even when authenticated', async () => {
    const store = await loadStore(false);
    mockGetAllSessions.mockResolvedValue([makeSession()]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 1, totalBytes: 1000 });

    await store.autoSyncPending();

    expect(mockGetAllSessions).not.toHaveBeenCalled();
  });
});

describe('autoSyncPending — sweeping pending sessions', () => {
  it('syncs a syncable session and skips an already-synced one', async () => {
    const store = await loadStore(true);
    mockGetAllSessions.mockResolvedValue([
      makeSession({ local_session_id: 'pending-1', status: 'stopped_local' }),
      makeSession({ local_session_id: 'already-synced', status: 'synced' }),
    ]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 1, totalBytes: 1000 });
    mockGetSession.mockImplementation(async (id: string) =>
      makeSession({ local_session_id: id, status: id === 'pending-1' ? 'stopped_local' : 'synced' }));
    mockGetChunksMeta.mockImplementation(async (id: string) => [makeChunk(id)]);

    await store.autoSyncPending();

    // Only the syncable one reaches mockUpload's backend calls.
    expect(mockStartNow).toHaveBeenCalledTimes(1);
    expect(mockStopDevice).toHaveBeenCalledTimes(1);
  });

  it('skips a session with zero recorded chunks', async () => {
    const store = await loadStore(true);
    mockGetAllSessions.mockResolvedValue([makeSession({ local_session_id: 'empty-1' })]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 0, totalBytes: 0 });

    await store.autoSyncPending();

    expect(mockStartNow).not.toHaveBeenCalled();
  });

  it('never touches the session currently open for live recording', async () => {
    const store = await loadStore(true);

    // Land a session in 'ready' with no network dance (offline/unauthed at
    // creation time keeps this test focused on the exclusion logic, not
    // createSession()'s own online branch — that has its own tests).
    _authed = false;
    const liveId = await store.createSession({
      title: 'Live one', session_type: 'voice_note', subject: '', agenda: '',
      participants: [], location_label: null,
    } as never);
    store.setSyncMode('local');
    await store.startRecording();
    expect(get(store).state).toBe('recording_offline');

    _authed = true; // the sweep itself requires an account
    mockGetAllSessions.mockResolvedValue([
      makeSession({ local_session_id: liveId, status: 'recording_offline' }),
      makeSession({ local_session_id: 'other-pending', status: 'stopped_local' }),
    ]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 1, totalBytes: 1000 });
    mockGetSession.mockImplementation(async (id: string) =>
      makeSession({ local_session_id: id, status: id === liveId ? 'recording_offline' : 'stopped_local' }));
    mockGetChunksMeta.mockImplementation(async (id: string) => [makeChunk(id)]);

    await store.autoSyncPending();

    // Exactly one startNow call: the live session, matching currentSession
    // while its state is still 'recording_offline', must have been skipped.
    expect(mockStartNow).toHaveBeenCalledTimes(1);
  });
});

describe('autoSyncPending — attachments', () => {
  it('kicks the attachment queue once the backend session exists, so "local only" attachments can leave', async () => {
    const store = await loadStore(true);
    mockGetAllSessions.mockResolvedValue([makeSession({ local_session_id: 'pending-1' })]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 1, totalBytes: 1000 });
    mockGetSession.mockImplementation(async (id: string) => makeSession({ local_session_id: id }));
    mockGetChunksMeta.mockImplementation(async (id: string) => [makeChunk(id)]);

    await store.autoSyncPending();
    await vi.waitFor(() => expect(mockAttachmentKick).toHaveBeenCalled());
  });
});

describe('autoSyncPending — does not overlap itself', () => {
  it('a second call while one is in flight is a no-op', async () => {
    const store = await loadStore(true);
    mockGetAllSessions.mockResolvedValue([makeSession({ local_session_id: 'slow-1' })]);
    mockGetSessionStats.mockResolvedValue({ chunkCount: 1, totalBytes: 1000 });
    mockGetSession.mockResolvedValue(makeSession({ local_session_id: 'slow-1' }));
    mockGetChunksMeta.mockResolvedValue([makeChunk('slow-1')]);

    let release: (() => void) | null = null;
    mockStartNow.mockImplementation(() => new Promise((resolve) => {
      release = () => resolve({ id: 'ks-new', room_id: null });
    }));

    const first  = store.autoSyncPending();
    const second = store.autoSyncPending(); // must see _autoSyncing already true and return immediately

    await vi.waitFor(() => { if (!release) throw new Error('startNow not called yet'); });
    release!();
    await Promise.all([first, second]);

    expect(mockGetAllSessions).toHaveBeenCalledTimes(1);
  });
});

describe('explicit send remains available for a stopped recording', () => {
  it('covers every combination of delivery flags, including an acknowledged last chunk', async () => {
    const { isSessionSyncable } = await import('./recorderStore');
    const flags = [
      'recorded_offline', 'deferred_visit', 'send_on_gesture', 'stream_capture',
      'server_partial', 'created_from_chunks', 'replacement_required', 'storage_write_failed',
      'audio_incomplete', 'audio_missing', 'audio_write_failed', 'native_write_failed',
      'native_capture', 'backend_stopped', 'backend_stop_pending',
    ];
    const session = makeSession({ status: 'stopped_local' });
    // The button is a stronger invariant than the fallback to an automatic
    // retry. Test both server identities and both remaining-audio states.
    for (let mask = 0; mask < 2 ** flags.length; mask++) {
      for (const [bit, flag] of flags.entries()) session.metadata[flag] = !!(mask & (1 << bit));
      for (const id of [null, 'server']) {
        session.knowledge_session_id = id;
        for (const missing of [0, 1]) {
          if (!isSessionSyncable(session, 1, missing)) throw new Error(JSON.stringify({ mask, id, missing }));
        }
      }
    }
    expect(isSessionSyncable(session, 0)).toBe(false);
    expect(isSessionSyncable({ ...session, status: 'synced' }, 1)).toBe(false);
  });
});
