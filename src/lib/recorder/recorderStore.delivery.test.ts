import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { AudioChunkMetadata, AudioChunkStatus, CreateSessionParams, LocalKnowledgeSession } from './types';

const sessions = new Map<string, LocalKnowledgeSession>();
const chunks = new Map<string, AudioChunkMetadata>();
const blobs = new Map<string, Blob>();
const trace: (number | 'stop' | 'synced')[] = [];

// Reads return fresh copies, including during retries and after a simulated restart.
const storage = {
  async saveReplacement(session: LocalKnowledgeSession) {
    sessions.set(session.local_session_id, structuredClone(session));
    for (const [id, chunk] of chunks) {
      if (chunk.local_session_id === session.local_session_id) {
        chunks.set(id, { ...chunk, status: 'saved', uploaded_at: null });
      }
    }
  },
  async saveSession(session: LocalKnowledgeSession) {
    if (session.status === 'synced' && sessions.get(session.local_session_id)?.status !== 'synced') {
      trace.push('synced');
    }
    sessions.set(session.local_session_id, structuredClone(session));
  },
  async getSession(id: string) { return structuredClone(sessions.get(id)); },
  async getAllSessions() { return structuredClone([...sessions.values()]); },
  async saveChunk(meta: AudioChunkMetadata, blob: Blob) {
    chunks.set(meta.local_chunk_id, structuredClone(meta));
    blobs.set(meta.local_chunk_id, structuredClone(blob));
  },
  async getChunksMeta(id: string) {
    return structuredClone([...chunks.values()].filter(c => c.local_session_id === id)
      .sort((a, b) => a.chunk_index - b.chunk_index));
  },
  getChunkBlob: vi.fn(async (id: string) => structuredClone(blobs.get(id))),
  async updateChunkStatus(id: string, status: AudioChunkStatus, at?: string) {
    chunks.set(id, { ...chunks.get(id)!, status, uploaded_at: at ?? null });
  },
  async getSessionStats(id: string) {
    const all = await storage.getChunksMeta(id);
    return { chunkCount: all.length, totalBytes: all.reduce((n, c) => n + c.size_bytes, 0) };
  },
};

const upload = vi.fn();
const server = vi.fn();
const create = vi.fn();
const register = vi.fn();
const attach = vi.fn();
const kick = vi.fn();
const stop = vi.fn();
const nativeStart = vi.fn();
const listChunks = vi.fn();
const readChunk = vi.fn();
let ios = false;
let appStateChange: ((state: { isActive: boolean }) => void) | undefined;
let authenticated = true;
vi.mock('./offlineStorage', () => ({ offlineStorage: storage }));
vi.mock('./knowledgeSessionApi', () => ({
  startNowKnowledgeSession: create,
  syncKnowledgeSessionFromRecorder: vi.fn(),
  startKnowledgeSession: vi.fn(),
  registerKnowledgeSessionDevice: register,
  getKnowledgeSessionServerState: server,
  attachRelatedThreads: attach,
  buildDevicePayload: () => ({}),
  toParticipantPayload: (names: string[]) => names.map(name => ({ name })),
  uploadAudioChunk: (data: { chunk_index: number }) => {
    trace.push(data.chunk_index);
    return upload(data);
  },
  stopRecordingDevice: (id: string, device: string) => {
    trace.push('stop');
    return stop(id, device);
  },
}));
vi.mock('./attachments/attachmentQueue', () => ({ attachmentQueue: { start: vi.fn(), kick, requeueForReplacement } }));
vi.mock('$lib/auth/auth', () => ({
  getUser: () => authenticated ? { token: 'test' } : null, isAuthenticated: () => authenticated, authStore: { subscribe: vi.fn() },
}));
vi.mock('@capacitor/app', () => ({
  App: {
    addListener(event: string, handler: (state: { isActive: boolean }) => void) {
      if (event === 'appStateChange') appStateChange = handler;
    },
  },
}));
vi.mock('$lib/plugins/eigenAudio', () => ({ EigenAudio: { listChunks, readChunk } }));
vi.mock('./chunkQueue', () => ({ chunkQueue: { init: vi.fn() } }));
vi.mock('./mockRecorderApi', () => ({ mockRecorderApi: {} }));
vi.mock('./pcmCapture', () => ({ PcmCapture: vi.fn() }));
vi.mock('./liveStreamClient', () => ({ LiveStreamClient: vi.fn() }));
vi.mock('$lib/platform', () => ({ isNative: () => true, isIOS: () => ios }));
vi.mock('./audioEngine', () => ({ getAudioEngine: () => 'native' }));
vi.mock('./audioRecorder', () => ({ AudioRecorder: vi.fn(), getSupportedMimeType: () => 'audio/webm' }));
vi.mock('./nativeAudioRecorder', () => ({
  NativeAudioRecorder: class {
    mimeType = 'audio/x-caf';
    onChunk!: (blob: Blob, index: number, start: number, end: number) => void;
    private interval = 5000;
    async start(id: string, interval: number) {
      this.interval = interval;
      nativeStart(id, interval);
    }
    async stop() {
      for (let i = 0; i < 3; i++) this.onChunk(new Blob([String(i)]), i, i * this.interval, (i + 1) * this.interval);
    }
    getElapsedMs() { return 3 * this.interval; }
    getMicLevel() { return 0; }
  },
}));

async function loadStore(onLine = true) {
  vi.resetModules();
  vi.stubGlobal('navigator', { onLine, userAgent: 'test', platform: 'test' });
  return import('./recorderStore');
}

async function seed(statuses: AudioChunkStatus[] = ['saved', 'saved', 'saved'], pending = true) {
  const date = '2026-01-01T00:00:00.000Z';
  await storage.saveSession({
    local_session_id: 'local', knowledge_session_id: 'ks', room_id: 'room', device_id: 'dev',
    remote_session_id: null, title: 'Visit', session_type: 'field_visit', mode: 'online',
    subject: '', agenda: '', participants: [], location_label: null,
    created_at: date, started_at: date, ended_at: '2026-01-01T00:00:15.000Z',
    status: 'stopped_local', duration_ms: 15000,
    metadata: { recorded_offline: false, device_name: 'test', backend_stop_pending: pending },
  });
  for (const [i, status] of statuses.entries()) {
    await storage.saveChunk({
      local_chunk_id: 'c' + i, local_session_id: 'local', chunk_index: i, status,
      saved_at: date, uploaded_at: status === 'uploaded' ? date : null, size_bytes: 1,
      mime_type: 'audio/x-caf', start_ms: i * 5000, end_ms: (i + 1) * 5000,
    }, new Blob([String(i)]));
  }
}

async function statuses(id = 'local') {
  return (await storage.getChunksMeta(id)).map(c => c.status);
}

beforeEach(() => {
  vi.useFakeTimers();
  authenticated = true;
  ios = false;
  appStateChange = undefined;
  vi.clearAllMocks();
  listChunks.mockReset().mockResolvedValue({ chunks: [] });
  readChunk.mockReset();
  create.mockReset().mockResolvedValue({ id: 'new', room_id: 'new-room' });
  register.mockReset().mockResolvedValue({ id: 'new-dev' });
  attach.mockReset().mockResolvedValue(undefined);
  upload.mockReset().mockResolvedValue(undefined);
  stop.mockReset().mockResolvedValue(undefined);
  server.mockReset().mockResolvedValue({ status: 'recording', ended_at: null });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessions.clear();
  chunks.clear();
  blobs.clear();
  trace.length = 0;
});

describe('durable audio delivery', () => {
  it('creates online, records offline, then sends every chunk before the stop on reconnection', async () => {
    const { recorderStore: store, isSessionSyncable } = await loadStore();
    vi.stubGlobal('window', new EventTarget());
    store.init();
    const id = await store.createSession({
      title: 'Meeting', session_type: 'meeting', subject: '', agenda: '',
      participants: [], location_label: null, knowledge_session_id: null,
    });
    window.dispatchEvent(new Event('offline'));
    await store.startRecording();
    expect(get(store).state).toBe('recording_offline');
    expect(nativeStart).toHaveBeenCalledWith(id, 5000);
    await store.stopRecording();

    const saved = (await storage.getSession(id))!;
    expect(saved).toMatchObject({
      status: 'stopped_local', knowledge_session_id: 'new', device_id: 'new-dev',
      metadata: { backend_stop_pending: true, recorded_offline: false },
    });
    expect(isSessionSyncable(saved, 3)).toBe(true);
    expect(trace).toEqual([]);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
    expect(create).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('new', 'new-dev');
    expect(await statuses(id)).toEqual(['uploaded', 'uploaded', 'uploaded']);
    expect(await storage.getSession(id)).toMatchObject({ status: 'synced', metadata: { backend_stop_pending: false } });
  });

  it('stops at a rejected chunk and retries the remaining audio after 20 seconds', async () => {
    const { recorderStore: store } = await loadStore();
    await seed();
    upload.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'));
    await store.autoSyncPending();
    expect(trace).toEqual([0, 1]);
    expect(await storage.getSession('local')).toMatchObject({
      status: 'stopped_local', metadata: { backend_stop_pending: true, backend_stop_issue: expect.any(Object) },
    });
    expect((await statuses())[0]).toBe('uploaded');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(trace).toEqual([0, 1, 1, 2, 'stop', 'synced']);
  });

  it('resumes only unconfirmed chunks from storage after restarting the app', async () => {
    await seed(['uploaded', 'uploading', 'error', 'pending_sync']);
    upload.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('offline'));
    await (await loadStore()).recorderStore.autoSyncPending();
    expect(trace).toEqual([1, 2]);
    await (await loadStore()).recorderStore.autoSyncPending();
    expect(trace).toEqual([1, 2, 2, 3, 'stop', 'synced']);
    expect(create).not.toHaveBeenCalled();
  });

  it('shares one ordered transfer across overlapping manual and automatic retries', async () => {
    const { recorderStore: store } = await loadStore();
    await seed();
    let resume!: () => void;
    upload.mockReturnValueOnce(new Promise<void>(resolve => { resume = resolve; }));
    const first = store.autoSyncPending();
    await vi.advanceTimersByTimeAsync(0);
    const second = store.mockUpload('local');
    await vi.advanceTimersByTimeAsync(0);
    expect(trace).toEqual([0]);
    resume();
    await Promise.all([first, second]);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
  });

  it('releases the end screen at the deadline and finishes uploading in the background', async () => {
    const { recorderStore: store } = await loadStore();
    await seed([]);
    const current = (await storage.getSession('local'))!;
    await storage.saveSession({ ...current, status: 'ready', ended_at: null, duration_ms: 0 });
    await store.loadSession('local');
    store.setSyncMode('local');
    await store.startRecording();
    store.setSyncMode('stream');
    let resume!: () => void;
    upload.mockReturnValueOnce(new Promise<void>(resolve => { resume = resolve; }));
    const stopping = store.stopRecording();
    await vi.advanceTimersByTimeAsync(44_999);
    expect(get(store).state).toBe('stopping');
    expect(trace).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(get(store)).toMatchObject({ state: 'stopped_local', savingStep: null });
    await stopping;
    expect((await storage.getSession('local'))?.metadata.backend_stop_pending).toBe(true);
    resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
    expect(get(store).state).toBe('synced');
  });

  it('sends missing audio before reconciling a completed session, without another stop', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['uploaded', 'saved']);
    server.mockResolvedValue({ status: 'completed', ended_at: '2026-01-01T00:00:15Z' });
    await store.reconcileWithServer();
    expect(trace).toEqual([1, 'synced']);
    expect(await statuses()).toEqual(['uploaded', 'uploaded']);
  });

  it('respects local mode even if the server is done, then accepts a manual send', async () => {
    const { recorderStore: store, isSessionSyncable } = await loadStore();
    await seed(['saved'], false);
    server.mockResolvedValue({ status: 'completed', ended_at: '2026-01-01T00:00:15Z' });
    await store.autoSyncPending();
    expect(trace).toEqual([]);
    const local = (await storage.getSession('local'))!;
    expect(local.status).toBe('stopped_local');
    expect(isSessionSyncable(local, 1)).toBe(true);
    await store.mockUpload('local');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect((await storage.getSession('local'))?.status).toBe('synced');
  });

  it('keeps unavailable audio pending without claiming upload or rescheduling forever', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['saved']);
    blobs.delete('c0');
    await store.mockUpload('local');
    expect(await storage.getSession('local')).toMatchObject({
      status: 'stopped_local', metadata: { backend_stop_pending: true, audio_missing: true },
    });
    expect((await statuses())[0]).not.toBe('uploaded');
    const reads = storage.getChunkBlob.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(600_000);
    await store.autoSyncPending();
    expect(storage.getChunkBlob).toHaveBeenCalledTimes(reads);
    expect(trace).toEqual([]);
  });

  it('rechecks storage before marking a session synced, even after a successful server stop', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['uploaded']);
    stop.mockImplementationOnce(async () => {
      const first = chunks.get('c0')!;
      await storage.saveChunk({ ...first, local_chunk_id: 'late', chunk_index: 1,
        status: 'saved', uploaded_at: null }, new Blob(['b']));
    });
    await store.autoSyncPending();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(trace).not.toContain('synced');
    expect((await storage.getSession('local'))?.status).toBe('stopped_local');
  });

  it('does not deliver the current recording during an automatic or manual retry', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['saved']);
    const current = (await storage.getSession('local'))!;
    await storage.saveSession({ ...current, status: 'ready', ended_at: null, duration_ms: 0 });
    await store.loadSession('local');
    store.setSyncMode('local');
    await store.startRecording();
    await store.autoSyncPending();
    await store.mockUpload('local');
    expect(get(store).state).toBe('recording_offline');
    expect((await storage.getSession('local'))?.status).toBe('recording_offline');
    expect(trace).toEqual([]);
  });

  it('never sends or relabels the live recording backup', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['backup_only']);
    await store.autoSyncPending();
    expect(trace).toEqual(['stop', 'synced']);
    expect(storage.getChunkBlob).not.toHaveBeenCalled();
    expect(await statuses()).toEqual(['backup_only']);
  });
});

describe('visits stay on the phone until recording ends', () => {
  const visit = { id: '01949746-d859-753b-a689-476e2758ea97', piano: 21 };
  const params: CreateSessionParams = {
    title: 'Atelier', session_type: 'field_visit', knowledge_session_id: null,
    subject: 'Piano', agenda: 'Accord', participants: ['Lou'], location_label: 'Salle',
    geo_lat: 1.25, geo_lng: -2.5, interaction_subtype: 'site_visit', business_context: 'service',
    knowledge_intent: 'collect_knowledge', target_type: 'corpus', target_corpus_id: 'corpus',
    workspace_id: 'workspace', project_id: 'project', thread_id: 'main', related_thread_ids: ['other'],
  };

  async function launch(online = true) {
    vi.stubGlobal('window', new EventTarget());
    const { recorderStore: store } = await loadStore(online);
    await store.init();
    return store;
  }

  it('starts a new field visit locally even online, then sends the complete payload and audio', async () => {
    const store = await launch();
    const id = await store.createSession(params);
    await store.startRecording();
    expect(nativeStart).toHaveBeenCalledWith(id, 30_000);
    expect(get(store)).toMatchObject({ state: 'recording_offline', liveStreamState: 'idle' });
    expect(await storage.getSession(id)).toMatchObject({
      knowledge_session_id: null, device_id: null, metadata: { deferred_visit: true },
    });
    await store.autoSyncPending();
    for (const call of [create, register, attach, server, upload, stop]) expect(call).not.toHaveBeenCalled();
    const start = (await storage.getSession(id))!.started_at;
    expect(start).toBeTruthy();
    await vi.advanceTimersByTimeAsync(90_000);
    await store.stopRecording();
    const saved = (await storage.getSession(id))!;
    expect(saved).toMatchObject({ status: 'synced', duration_ms: 90_000, knowledge_session_id: 'new' });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Atelier', session_type: 'field_visit', subject: 'Piano', agenda: 'Accord',
      participants: [{ name: 'Lou' }], location_label: 'Salle', geo_lat: 1.25, geo_lng: -2.5,
      interaction_subtype: 'site_visit', business_context: 'service', knowledge_intent: 'collect_knowledge',
      target_type: 'corpus', target_corpus_id: 'corpus', workspace_id: 'workspace', project_id: 'project',
      thread_id: 'main', metadata_json: expect.objectContaining({
        sync_surface: 'offline_flush', duration_ms: 90_000, recorded_started_at: start,
        recorded_ended_at: new Date(Date.parse(start!) + 90_000).toISOString(),
      }),
    }), id + ':create');
    expect(attach).toHaveBeenCalledWith('new', ['other']);
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(register.mock.invocationCallOrder[0]);
    expect(register.mock.invocationCallOrder[0]).toBeLessThan(upload.mock.invocationCallOrder[0]);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
  });

  it('recognizes a Pocket reference independently of type, before and after reconnection', async () => {
    const store = await launch();
    const { visitDestination } = await import('../visits');
    window.dispatchEvent(new Event('offline'));
    const id = await store.createSession({ ...params, session_type: 'meeting', visit });
    await store.startRecording();
    expect(nativeStart).toHaveBeenCalledWith(id, 30_000);
    await store.stopRecording();
    expect(create).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
    const destination = async () => visitDestination({ action: 'open', id: visit.id }, await storage.getAllSessions());
    expect((await destination()).path).toBe('/recorder/session/' + id);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].metadata_json.external_visit).toEqual({ source: 'pytune', ...visit });
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
    expect((await destination()).path).toBe('/recorder/session/' + id);
  });

  async function localVisit() {
    const store = await launch();
    const id = await store.createSession(params);
    store.setSyncMode('local');
    await store.startRecording();
    await store.stopRecording();
    expect((await storage.getSession(id))?.metadata.send_on_gesture).toBe(true);
    expect(await statuses(id)).toEqual(['saved', 'saved', 'saved']);
    expect(create).not.toHaveBeenCalled();
    return { store, id };
  }

  it('keeps a local-only visit private after a restart and reconnection without a gesture', async () => {
    const { id } = await localVisit();
    const restart = await launch(false);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    await restart.autoSyncPending();
    const saved = (await storage.getSession(id))!;
    expect(saved).toMatchObject({
      status: 'stopped_local', knowledge_session_id: null, metadata: { send_on_gesture: true },
    });
    const { isSessionSyncable } = await import('./recorderStore');
    expect(isSessionSyncable(saved, 3)).toBe(true);
    for (const call of [create, register, attach, server, upload, stop]) expect(call).not.toHaveBeenCalled();
  });

  it('remembers an offline send across restart and creates the visit only on reconnection', async () => {
    const { store, id } = await localVisit();
    window.dispatchEvent(new Event('offline'));
    await store.mockUpload(id);
    const restart = await launch(false);
    await restart.autoSyncPending();
    const pending = (await storage.getSession(id))!;
    expect(pending.status).toBe('stopped_local');
    expect(pending.metadata).not.toHaveProperty('send_on_gesture');
    for (const call of [create, register, attach, server, upload, stop]) expect(call).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
    expect(await storage.getSession(id)).toMatchObject({
      status: 'synced', knowledge_session_id: 'new', metadata: { backend_stop_pending: false },
    });
    expect(await statuses(id)).toEqual(['uploaded', 'uploaded', 'uploaded']);
  });

  it.each(['upload', 'stop'] as const)(
    'persists consent before creating a visit, then automatically resumes a failed %s after restart',
    async failure => {
      const { store, id } = await localVisit();
      // Capture the durable record at the first network call, before an error handler can change it.
      const atCreation: LocalKnowledgeSession[] = [];
      create.mockImplementationOnce(async () => {
        atCreation.push((await storage.getSession(id))!);
        return { id: 'new', room_id: 'new-room' };
      });
      if (failure === 'upload') {
        upload.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('interrupted'));
      } else {
        stop.mockRejectedValueOnce(new Error('interrupted'));
      }

      expect(await store.mockUpload(id)).toBe(false);
      expect(atCreation).toHaveLength(1);
      expect(atCreation[0].metadata).not.toHaveProperty('send_on_gesture');
      expect(trace).toEqual(failure === 'upload' ? [0, 1] : [0, 1, 2, 'stop']);
      const restart = await launch();
      const saved = (await storage.getSession(id))!;
      expect(saved).toMatchObject({
        status: 'stopped_local', knowledge_session_id: 'new', device_id: 'new-dev',
        metadata: { backend_stop_pending: true },
      });
      expect(saved.metadata).not.toHaveProperty('send_on_gesture');
      expect(await statuses(id)).toEqual(failure === 'upload'
        ? ['uploaded', 'saved', 'saved'] : ['uploaded', 'uploaded', 'uploaded']);

      await restart.autoSyncPending();
      expect(trace).toEqual(failure === 'upload'
        ? [0, 1, 1, 2, 'stop', 'synced'] : [0, 1, 2, 'stop', 'stop', 'synced']);
      expect(create).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith('new', 'new-dev');
      expect(await statuses(id)).toEqual(['uploaded', 'uploaded', 'uploaded']);
      expect(await storage.getSession(id)).toMatchObject({
        status: 'synced', metadata: { backend_stop_pending: false },
      });
    },
  );

  it('does not mistake the anonymous default for a deliberate local choice', async () => {
    authenticated = false;
    const store = await launch();
    const id = await store.createSession(params);
    await store.startRecording();
    await store.stopRecording();
    expect((await storage.getSession(id))!.metadata.send_on_gesture).not.toBe(true);
    expect(create).not.toHaveBeenCalled();
    authenticated = true;
    await store.autoSyncPending();
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
  });

  it.each(['field_visit', 'voice_note'] as const)('freezes the first %s creation across lost responses and restarts', async session_type => {
    const store = await launch();
    window.dispatchEvent(new Event('offline'));
    const id = await store.createSession({ ...params, session_type });
    await store.startRecording();
    await store.stopRecording();
    let storedPayload: string | undefined;
    create.mockImplementationOnce(async () => {
      storedPayload = (await storage.getSession(id))?.metadata.creation_payload;
      throw new Error('response lost');
    });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(create).toHaveBeenCalledTimes(1);
    const original = structuredClone(create.mock.calls[0]);
    expect(original[1]).toBe(id + ':create');
    expect(storedPayload).toBe(JSON.stringify(original[0]));
    expect(upload).not.toHaveBeenCalled();
    const pending = (await storage.getSession(id))!;
    await storage.saveSession({ ...pending, title: 'Edited locally' });
    const restart = await launch();
    await restart.autoSyncPending();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toStrictEqual(original);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
  });

  it('leaves a photo queued until the backend id is saved', async () => {
    const store = await launch();
    const id = await store.createSession(params);
    await store.startRecording();
    const { createAttachmentQueue } = await vi.importActual<typeof import('./attachments/attachmentQueue')>('./attachments/attachmentQueue');
    const { MockAttachmentApi } = await import('./attachments/mockAttachmentApi');
    const { sha256Hex } = await import('./attachments/imagePrep');
    const api = new MockAttachmentApi();
    const file = new Blob(['jpeg'], { type: 'image/jpeg' });
    let row: import('./attachments/localTypes').LocalAttachment | undefined;
    const queue = createAttachmentQueue({
      storage: {
        async putAttachment(meta) { row = structuredClone(meta); },
        async getAttachment() { return structuredClone(row); },
        async getAttachmentsBySession() { return row ? [row] : []; },
        async getAllAttachments() { return row ? [row] : []; },
        async getAttachmentBlob() { return file; },
        async deleteAttachment() { row = undefined; },
      },
      getApi: async () => api, isOnline: () => true, now: Date.now, uuid: () => 'photo',
      getRemoteSessionId: async local => (await storage.getSession(local))?.knowledge_session_id ?? null,
      random: () => 0.5, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: vi.fn(),
    });
    kick.mockImplementationOnce(queue.kick);
    await queue.add({ localSessionId: id, file, filename: 'test.jpg', title: 'Piano', kind: 'photo',
      startOffsetMs: 2000, sha256: await sha256Hex(file) });
    await queue.whenIdle();
    expect(api.uploadAttempts).toBe(0);
    await store.stopRecording();
    await vi.advanceTimersByTimeAsync(0);
    await queue.whenIdle();
    expect(await api.list('new')).toMatchObject([{ client_attachment_id: 'photo', title: 'Piano' }]);
  });

});

const requeueForReplacement = vi.fn(async (_id: string) => {});
const timedOut = { status: 'cancelled', cancel_reason: 'no_activity_timeout', ended_at: null };

async function refusal(status: number, code: string) {
  // The recorder and the test need the same ApiError class after vi.resetModules().
  const { ApiError } = await import('$lib/auth/api');
  return new ApiError(status, code, false, code);
}

async function rejectOldSession(status = 409, code = 'session_cancelled') {
  server.mockResolvedValue(timedOut);
  const error = await refusal(status, code);
  upload.mockImplementation(async ({ knowledge_session_id }: { knowledge_session_id: string }) => {
    if (knowledge_session_id === 'ks') throw error;
  });
}

function replacementChunks() {
  return upload.mock.calls.map(([data]) => data)
    .filter(data => data.knowledge_session_id === 'new')
    .map(data => data.chunk_index);
}

describe('replacement of a refused server session', () => {
  it('confirms inactivity via GET, saves the new identity first and keeps the visit and Threads', async () => {
    const { recorderStore: store } = await loadStore();
    await seed();
    const external_visit = { source: 'pytune', id: '01949746-d859-753b-a689-476e2758ea97', piano: 21 } as const;
    const session = (await storage.getSession('local'))!;
    await storage.saveSession({
      ...session, location_label: 'Atelier', participants: ['Lou'], thread_id: 'main', related_thread_ids: ['other'],
      metadata: { ...session.metadata, external_visit },
    });
    const error = await refusal(409, 'session_cancelled');
    server.mockResolvedValue(timedOut);
    const identities: (string | null | undefined)[] = [];
    upload.mockImplementation(async ({ knowledge_session_id }: { knowledge_session_id: string }) => {
      if (knowledge_session_id === 'ks') throw error;
      identities.push((await storage.getSession('local'))?.knowledge_session_id);
    });

    await store.autoSyncPending();

    expect(server).toHaveBeenCalledWith('ks');
    expect(server.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Visit', session_type: 'field_visit', location_label: 'Atelier',
      participants: [{ name: 'Lou' }], thread_id: 'main', metadata_json: expect.objectContaining({ external_visit }),
    }), 'local:replace:ks');
    expect(attach).toHaveBeenCalledWith('new', ['other']);
    expect(requeueForReplacement).toHaveBeenCalledWith('local');
    expect(identities).toEqual(['new', 'new', 'new']);
    expect(replacementChunks()).toEqual([0, 1, 2]);
    expect(stop).toHaveBeenCalledWith('new', 'new-dev');
    const saved = (await storage.getSession('local'))!;
    expect(saved).toMatchObject({
      status: 'synced', knowledge_session_id: 'new', device_id: 'new-dev',
      metadata: { external_visit, replaced_session_id: 'ks' },
    });
    const { visitDestination } = await import('../visits');
    expect(visitDestination({ action: 'open', id: external_visit.id }, [saved]).path).toBe('/recorder/session/local');
  });

  it.each([
    { kind: 'cancelled by a person', status: 409, code: 'session_cancelled', state: { ...timedOut, cancel_reason: 'user' } },
    { kind: 'unconfirmed cancellation', status: 409, code: 'session_cancelled', state: { ...timedOut, status: 'recording' } },
    { kind: 'closed', status: 409, code: 'session_closed' },
    { kind: 'forbidden', status: 403, code: 'forbidden' },
    { kind: 'not found', status: 404, code: 'not_found' },
    { kind: 'partially uploaded', status: 409, code: 'session_cancelled', partial: true },
  ])('requires a gesture for $kind, then sends all chunks to the new session', async row => {
    const { recorderStore: store, isSessionSyncable } = await loadStore();
    await seed(['partial' in row && row.partial ? 'uploaded' : 'saved', 'saved']);
    await rejectOldSession(row.status, row.code);
    server.mockResolvedValue('state' in row ? row.state : row.code === 'session_cancelled'
      ? timedOut : { status: 'recording', ended_at: null });
    await store.autoSyncPending();
    const blocked = (await storage.getSession('local'))!;
    expect(blocked).toMatchObject({
      status: 'stopped_local', knowledge_session_id: 'ks',
      metadata: { replacement_required: true, backend_stop_issue: expect.any(Object) },
    });
    expect(isSessionSyncable(blocked, 2)).toBe(true);
    expect(blobs.size).toBe(2);
    const attempts = upload.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    await store.autoSyncPending();
    expect(upload).toHaveBeenCalledTimes(attempts);
    expect(stop).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();

    await store.mockUpload('local');
    expect(create).toHaveBeenCalledTimes(1);
    expect(replacementChunks()).toEqual([0, 1]);
    expect(await statuses()).toEqual(['uploaded', 'uploaded']);
    expect((await storage.getSession('local'))?.status).toBe('synced');
  });

  it('checks a 409 received during upload even when the previous GET said recording', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['saved']);
    await rejectOldSession();
    server.mockResolvedValueOnce({ status: 'recording', ended_at: null });
    await store.autoSyncPending();
    expect(server).toHaveBeenCalledTimes(2);
    expect(upload.mock.invocationCallOrder[0]).toBeLessThan(server.mock.invocationCallOrder[1]);
    expect(server.mock.invocationCallOrder[1]).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(replacementChunks()).toEqual([0]);
  });

  it('never sends on a 404 preflight, even if a different server would accept the bytes', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['saved']);
    server.mockRejectedValue(await refusal(404, 'not_found'));
    await store.autoSyncPending();
    await store.autoSyncPending();
    expect(server).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect((await storage.getSession('local'))?.metadata.replacement_reason).toBe('not_found');
  });

  it('does not trust session_cancelled when the GET returns 404', async () => {
    const { recorderStore: store } = await loadStore();
    await seed(['saved']);
    await rejectOldSession();
    server.mockResolvedValueOnce({ status: 'recording', ended_at: null }).mockRejectedValue(await refusal(404, 'not_found'));
    await store.autoSyncPending();
    expect(upload).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    expect((await storage.getSession('local'))?.metadata.replacement_required).toBe(true);
    expect(await statuses()).toEqual(['saved']);
  });

  it.each(['lost response', 'active_room_conflict'])('retries with a stable key and identical body after %s', async reason => {
    const { recorderStore: store } = await loadStore();
    await seed(['saved']);
    await rejectOldSession();
    const error = reason === 'active_room_conflict' ? await refusal(409, reason) : new Error('lost response');
    create.mockRejectedValueOnce(error);
    await store.autoSyncPending();
    expect(create).toHaveBeenCalledTimes(1);
    const original = structuredClone(create.mock.calls[0]);
    expect(original[1]).toBe('local:replace:ks');
    expect((await storage.getSession('local'))?.metadata.replacement_required).not.toBe(true);
    expect(replacementChunks()).toEqual([]);

    const restart = await loadStore();
    await rejectOldSession();
    await restart.recorderStore.autoSyncPending();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toStrictEqual(original);
    expect(replacementChunks()).toEqual([0]);
    expect((await storage.getSession('local'))?.status).toBe('synced');
  });
});

describe('one startup repair before any retry', () => {
  async function legacy(status: LocalKnowledgeSession['status'], list: AudioChunkStatus[], noId = false) {
    await seed(list);
    const s = (await storage.getSession('local'))!;
    await storage.saveSession({ ...s, status, duration_ms: 0, ended_at: null,
      ...(noId ? { knowledge_session_id: null, device_id: null } : {}) });
    trace.length = 0; // Ignore the fixture's initial write of the legacy status.
    return (await storage.getSession('local'))!;
  }

  it.each(['recording_offline', 'paused'] as const)('repairs %s once, keeps every block and waits for a gesture', async status => {
    await legacy(status, ['saved', 'saved', 'saved']);
    const last = '2026-01-01T00:00:17.000Z';
    chunks.get('c0')!.saved_at = last;
    chunks.get('c1')!.end_ms = 16600;
    const before = await storage.getChunksMeta('local');
    const { recorderStore: store } = await loadStore();
    const init = store.init();
    expect(store.init()).toBe(init);
    await Promise.all([store.autoSyncPending(), store.loadSession('local')]);
    const repaired = (await storage.getSession('local'))!;
    expect(repaired).toMatchObject({ status: 'stopped_local', duration_ms: 16600, ended_at: last });
    expect(repaired.metadata).not.toHaveProperty('backend_stop_pending');
    expect(get(store).elapsedMs).toBe(16600);
    expect(await storage.getChunksMeta('local')).toEqual(before);
    expect(blobs.size).toBe(3);
    const restart = await loadStore();
    await restart.recorderStore.init();
    expect(await storage.getSession('local')).toEqual(repaired);
    expect(trace).toEqual([]);
    await restart.recorderStore.mockUpload('local');
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
  });

  it.each(['synced', 'mock_synced'] as const)('only fixes duration for a fully uploaded %s', async status => {
    const original = await legacy(status, ['uploaded', 'uploaded']);
    const { recorderStore: store } = await loadStore();
    await store.init();
    expect(await storage.getSession('local')).toEqual({ ...original, duration_ms: 10000 });
    expect(trace).toEqual([]);
  });

  it('demotes a false synced state before reconciliation, even when the server already ended', async () => {
    const original = await legacy('synced', ['uploaded', 'saved']);
    await storage.saveSession({ ...original, duration_ms: 9500, ended_at: '2026-01-01T00:00:10.000Z' });
    server.mockResolvedValue({ status: 'completed', ended_at: '2026-01-01T00:00:09.000Z' });
    const { recorderStore: store } = await loadStore();
    store.init();
    await store.autoSyncPending();
    expect(server).toHaveBeenCalledWith('ks');
    const repaired = (await storage.getSession('local'))!;
    expect(repaired).toMatchObject({ status: 'stopped_local', duration_ms: 9500, ended_at: '2026-01-01T00:00:10.000Z' });
    expect(repaired.metadata).not.toHaveProperty('backend_stop_pending');
    expect(await statuses()).toEqual(['uploaded', 'saved']);
    expect(trace).toEqual([]);
  });

  it('retains the existing automatic send for a repaired recording without a server id', async () => {
    await legacy('recording_offline', ['saved', 'saved'], true);
    const { recorderStore: store } = await loadStore();
    store.init();
    await store.autoSyncPending();
    expect(await storage.getSession('local')).toMatchObject({ duration_ms: 10000, status: 'synced' });
    expect(trace).toEqual([0, 1, 'stop', 'synced']);
  });

  it('ignores a local session without chunks', async () => {
    const original = await legacy('recording_offline', []);
    const { recorderStore: store } = await loadStore();
    await store.init();
    expect(await storage.getSession('local')).toEqual(original);
  });

  it.each(['recording_offline', 'paused', 'synced', 'stopped_local'] as const)('holds a %s incomplete stream for manual replacement', async status => {
    const original = await legacy(status, ['backup_only', 'backup_only']);
    if (status === 'synced' || status === 'stopped_local') {
      await storage.saveSession({ ...original, metadata: { ...original.metadata, server_partial: true } });
    }
    const { recorderStore: store, isSessionSyncable } = await loadStore();
    await store.init();
    const held = (await storage.getSession('local'))!;
    expect(held).toMatchObject({
      status: 'stopped_local', duration_ms: 10000,
      metadata: { replacement_reason: 'stream_incomplete', replacement_required: true },
    });
    expect(isSessionSyncable(held, 2, 0)).toBe(true);
    // The pre-E2 stopped stream is still recording on the server.
    if (status !== 'stopped_local') server.mockResolvedValue({ status: 'completed', ended_at: original.ended_at });
    const restart = await loadStore();
    await restart.recorderStore.init();
    await restart.recorderStore.autoSyncPending();
    expect(await storage.getSession('local')).toEqual(held);
    expect(await statuses()).toEqual(['backup_only', 'backup_only']);
    expect(create).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
    expect(await restart.recorderStore.mockUpload('local')).toBe(true);
    expect(replacementChunks()).toEqual([0, 1]);
    expect(await Promise.all(upload.mock.calls.map(([chunk]) => chunk.blob.text()))).toEqual(['0', '1']);
    expect(trace).toEqual([0, 1, 'stop', 'synced']);
    expect(stop).toHaveBeenCalledWith('new', 'new-dev');
    expect(await statuses()).toEqual(['uploaded', 'uploaded']);
    const sent = (await storage.getSession('local'))!;
    expect(sent).toMatchObject({ status: 'synced', knowledge_session_id: 'new' });
    expect(sent.metadata.server_partial).not.toBe(true);
  });

  it('cannot create and mark an empty replacement as sent', async () => {
    const original = await legacy('stopped_local', []);
    await storage.saveSession({ ...original, metadata: { ...original.metadata, replacement_required: true } });
    const { recorderStore: store } = await loadStore();
    expect(await store.mockUpload('local')).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect((await storage.getSession('local'))?.status).toBe('stopped_local');
  });

  it('skips the active recording, including when paused', async () => {
    const original = await legacy('paused', ['saved']);
    await loadStore();
    const { repairSessions } = await import('./sessionRepair');
    await repairSessions(id => id === 'local');
    expect(await storage.getSession('local')).toEqual(original);
  });
});

describe('lost audio and full storage', () => {
  async function lostMiddleChunk(issue: 'audio_missing' | 'audio_write_failed') {
    await seed();
    blobs.delete('c1');
    if (issue === 'audio_write_failed') chunks.delete('c1');
    const original = (await storage.getSession('local'))!;
    await storage.saveSession({
      ...original, knowledge_session_id: null, device_id: null, room_id: null, mode: 'offline',
      metadata: {
        ...original.metadata, [issue]: true, deferred_visit: true, recorded_offline: true,
        ...(ios ? { native_capture: true, native_failed_indexes: [1] } : {}),
      },
    });
  }

  it.each(['audio_missing', 'audio_write_failed'] as const)(
    'waits for consent on %s and sends the surviving audio once, including chunks after the gap',
    async issue => {
      await lostMiddleChunk(issue);
      const { recorderStore: store } = await loadStore();
      await store.init();
      await store.autoSyncPending();
      expect(create).not.toHaveBeenCalled();
      expect(trace).toEqual([]);
      expect(await storage.getSession('local')).toMatchObject({
        status: 'stopped_local', metadata: { [issue]: true },
      });

      await store.loadSession('local');
      expect(await store.mockUpload('local')).toBe(true);
      expect(create.mock.calls[0][0].metadata_json.audio_incomplete).toBe(true);
      expect(trace).toEqual([0, 2, 'stop', 'synced']);
      expect(await Promise.all(upload.mock.calls.map(([chunk]) => chunk.blob.text()))).toEqual(['0', '2']);
      expect(stop).toHaveBeenCalledWith('new', 'new-dev');
      const sent = { status: 'synced', metadata: { audio_incomplete: true, backend_stop_pending: false } };
      expect(get(store).currentSession).toMatchObject(sent);
      expect(await storage.getSession('local')).toMatchObject(sent);
      const saved = await storage.getChunksMeta('local');
      expect(saved.filter(c => c.status === 'uploaded').map(c => c.chunk_index)).toEqual([0, 2]);

      const { recorderStore: restart } = await loadStore();
      await restart.init();
      await restart.autoSyncPending();
      await restart.loadSession('local');
      expect(get(restart).currentSession).toMatchObject(sent);
      expect(await storage.getAllSessions()).toMatchObject([sent]);
      expect(create).toHaveBeenCalledTimes(1);
      expect(trace).toEqual([0, 2, 'stop', 'synced']);
    },
  );

  it('detects a lost blob before creation, then waits for a new gesture if the partial stop fails', async () => {
    await seed();
    const original = (await storage.getSession('local'))!;
    await storage.saveSession({ ...original, knowledge_session_id: null, device_id: null, room_id: null });
    blobs.delete('c1');
    const { recorderStore: store } = await loadStore();
    await store.autoSyncPending();
    expect((await storage.getSession('local'))?.metadata.audio_missing).toBe(true);
    expect(create).not.toHaveBeenCalled();
    stop.mockRejectedValueOnce(new Error('refused'));
    expect(await store.mockUpload('local')).toBe(false);
    expect(create.mock.calls[0][0].metadata_json.audio_incomplete).toBe(true);
    expect(trace).toEqual([0, 2, 'stop']);
    const { recorderStore: restart } = await loadStore();
    await restart.init();
    await restart.autoSyncPending();
    expect(trace).toEqual([0, 2, 'stop']);
    expect(await restart.mockUpload('local')).toBe(true);
    expect(trace).toEqual([0, 2, 'stop', 'stop', 'synced']);
    expect((await storage.getSession('local'))?.metadata.audio_incomplete).toBe(true);
    expect(await statuses()).toEqual(['uploaded', 'saved', 'uploaded']);
  });

  it('restores a failed iPhone block from disk before sending a complete visit automatically', async () => {
    ios = true;
    await lostMiddleChunk('audio_write_failed');
    listChunks.mockResolvedValue({
      chunks: [0, 1, 2].map(index => ({
        index, startMs: 5000 * index, endMs: 5000 * (index + 1),
        sizeBytes: 1, mimeType: 'audio/mp4', isStereo: false,
      })),
    });
    readChunk.mockResolvedValue({ base64: btoa('1') });
    const { recorderStore: store } = await loadStore();
    await store.init();
    await store.autoSyncPending();
    expect(readChunk).toHaveBeenCalledTimes(1);
    expect(readChunk).toHaveBeenCalledWith({ sessionId: 'local', index: 1 });
    expect(readChunk.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(create.mock.calls[0][0].metadata_json.audio_incomplete).not.toBe(true);
    expect(trace).toEqual([0, 1, 2, 'stop', 'synced']);
    const restored = (await storage.getChunksMeta('local'))[1];
    expect(restored).toMatchObject({ chunk_index: 1, status: 'uploaded' });
    expect(await (await storage.getChunkBlob(restored.local_chunk_id))?.text()).toBe('1');
    const saved = (await storage.getSession('local'))!;
    expect(saved.status).toBe('synced');
    expect(saved.metadata.audio_write_failed).not.toBe(true);
    expect(saved.metadata.audio_incomplete).not.toBe(true);
  });

  it('shows the end screen on quota failure and retries the session write offline on foreground', async () => {
    vi.stubGlobal('window', new EventTarget());
    const { recorderStore: store } = await loadStore();
    await store.init();
    const id = await store.createSession({
      title: 'Visit', session_type: 'field_visit', knowledge_session_id: null,
      subject: '', agenda: '', participants: [], location_label: null,
    });
    store.setSyncMode('local');
    window.dispatchEvent(new Event('offline'));
    await store.startRecording();
    const persist = storage.saveSession;
    const full = vi.spyOn(storage, 'saveSession').mockImplementation(async session => {
      if (session.status === 'stopped_local') throw new DOMException('Full', 'QuotaExceededError');
      await persist(session);
    });
    try {
      await store.stopRecording();
      expect(get(store)).toMatchObject({
        state: 'stopped_local', savingStep: null,
        currentSession: { local_session_id: id, status: 'stopped_local', metadata: { storage_write_failed: true } },
      });
      expect((await storage.getSession(id))?.status).toBe('recording_offline');
      expect(await statuses(id)).toEqual(['saved', 'saved', 'saved']);
    } finally {
      full.mockRestore();
    }

    await vi.dynamicImportSettled();
    expect(appStateChange).toBeDefined();
    appStateChange!({ isActive: true });
    await vi.advanceTimersByTimeAsync(0);
    const saved = (await storage.getSession(id))!;
    expect(saved).toMatchObject({
      status: 'stopped_local', duration_ms: 90_000, ended_at: expect.any(String),
      metadata: { send_on_gesture: true },
    });
    expect(saved.metadata.storage_write_failed).not.toBe(true);
    expect(get(store).currentSession?.metadata.storage_write_failed).not.toBe(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await storage.getSession(id)).toEqual(saved);
    expect(create).not.toHaveBeenCalled();
    expect(trace).toEqual([]);
  });
});
