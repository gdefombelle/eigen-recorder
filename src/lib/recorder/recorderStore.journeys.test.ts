/** The store and LiveStreamClient are real. Only the device, network and persistent storage are fakes. */
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioChunkUploadParams } from './knowledgeSessionApi';
import type { AudioChunkMetadata, AudioChunkStatus, CreateSessionParams, LocalKnowledgeSession } from './types';

const sessions = new Map<string, LocalKnowledgeSession>();
const chunks = new Map<string, AudioChunkMetadata>();
const blobs = new Map<string, Blob>();
const calls: string[] = [];
const uploads: AudioChunkUploadParams[] = [];

// Kept across vi.resetModules(). A saved copy cannot change through a reference held by the store.
const storage = {
  async saveSession(session: LocalKnowledgeSession) {
    if (session.status === 'synced') calls.push('synced');
    sessions.set(session.local_session_id, structuredClone(session));
  },
  async saveReplacement(session: LocalKnowledgeSession) {
    sessions.set(session.local_session_id, structuredClone(session));
    for (const [id, chunk] of chunks) {
      if (chunk.local_session_id === session.local_session_id) {
        chunks.set(id, { ...chunk, status: 'saved', uploaded_at: null });
      }
    }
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
  async getChunkBlob(id: string) { return structuredClone(blobs.get(id)); },
  async updateChunkStatus(id: string, status: AudioChunkStatus, at?: string) {
    chunks.set(id, { ...chunks.get(id)!, status, uploaded_at: at ?? null });
  },
  async getSessionStats(id: string) {
    const all = await storage.getChunksMeta(id);
    return { chunkCount: all.length, totalBytes: all.reduce((n, c) => n + c.size_bytes, 0) };
  },
};

let creations = 0;
const serverState = vi.fn();
const creation = vi.fn();
const startNative = vi.fn();
const files = [0, 1, 2].map(index => ({
  index, startMs: 30_000 * index, endMs: 30_000 * (index + 1), mimeType: 'audio/mp4',
  sizeBytes: 1, isStereo: false,
}));
// Real NativeAudioRecorder and importer. Simulate a suspended WebView:
// the stop scan must find the files without any foreground notification.
vi.mock('$lib/plugins/eigenAudio', () => ({
  EigenAudio: {
    addListener: async () => ({ remove: async () => {} }),
    startRecording: startNative,
    stopRecording: async () => ({ durationMs: 90_000 }),
    listChunks: async () => ({ chunks: files }),
    readChunk: async ({ index }: { index: number }) => ({ base64: btoa(String(index)) }),
    getElapsedMs: async () => ({ value: 0 }),
    getMicLevel: async () => ({ value: 0 }),
  },
}));
const stop = vi.fn();
const recover = vi.fn();
vi.mock('./offlineStorage', () => ({ offlineStorage: storage }));
vi.mock('./knowledgeSessionApi', () => ({
  startNowKnowledgeSession: async (...args: unknown[]) => {
    creation(...args);
    const id = 's' + ++creations;
    calls.push('create ' + id);
    return { id, room_id: 'room-' + id };
  },
  syncKnowledgeSessionFromRecorder: async (id: string) => { calls.push('patch ' + id); },
  startKnowledgeSession: async (id: string) => { calls.push('start ' + id); },
  registerKnowledgeSessionDevice: async (id: string) => {
    calls.push('device ' + id);
    return { id: 'dev-' + id };
  },
  getKnowledgeSessionServerState: (id: string) => {
    calls.push('get ' + id);
    return serverState(id);
  },
  attachRelatedThreads: vi.fn(),
  buildDevicePayload: () => ({}),
  toParticipantPayload: () => [],
  uploadAudioChunk: async (data: AudioChunkUploadParams) => {
    calls.push('chunk ' + data.knowledge_session_id + ' ' + data.chunk_index);
    uploads.push(data);
  },
  stopRecordingDevice: (id: string, device: string) => {
    calls.push('stop ' + id);
    return stop(id, device);
  },
  audioRecovery: recover,
}));
vi.mock('./attachments/attachmentQueue', () => ({
  attachmentQueue: { start: vi.fn(), kick: vi.fn(), requeueForReplacement: vi.fn() },
}));
vi.mock('$lib/auth/auth', () => ({
  getUser: () => ({ token: 'test' }), isAuthenticated: () => true, authStore: { subscribe: vi.fn() },
}));
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn() } }));
vi.mock('./chunkQueue', () => ({ chunkQueue: { init: vi.fn() } }));
vi.mock('./mockRecorderApi', () => ({ mockRecorderApi: {} }));
vi.mock('$lib/platform', () => ({ isNative: () => true, isIOS: () => true }));
vi.mock('./audioEngine', () => ({ getAudioEngine: () => 'native' }));
vi.mock('./audioRecorder', () => ({ AudioRecorder: vi.fn(), getSupportedMimeType: () => 'audio/webm' }));

const frameMs = 320;
let produced = 0;
vi.mock('./pcmCapture', () => ({
  LIVE_SAMPLE_RATE: 16_000, FRAME_DURATION_MS: frameMs,
  PcmCapture: class {
    onFrame!: (pcm: ArrayBuffer, index: number, startMs: number, endMs: number) => void;
    amplifiedStream = {};
    timer?: ReturnType<typeof setInterval>;
    async start() {
      this.timer = setInterval(() => {
        const index = produced++;
        this.onFrame(new ArrayBuffer(10_240), index, index * frameMs, produced * frameMs);
      }, frameMs);
    }
    getElapsedMs() { return produced * frameMs; }
    stop() { clearInterval(this.timer); }
    async pause() { this.stop(); }
    async resume() { this.amplifiedStream = {}; await this.start(); }
  },
}));

const emitted: string[] = [];
class FakeRecorder {
  mimeType = 'audio/webm';
  state = 'inactive';
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  timer?: ReturnType<typeof setInterval>;
  last = Date.now();

  start(interval: number) {
    this.state = 'recording';
    this.timer = setInterval(() => this.requestData(), interval);
  }
  requestData() {
    if (Date.now() <= this.last) return;
    const text = this.last + '..' + Date.now();
    emitted.push(text);
    this.last = Date.now();
    this.ondataavailable?.({ data: new Blob([text], { type: this.mimeType }) });
  }
  stop() {
    this.state = 'inactive';
    clearInterval(this.timer);
    void Promise.resolve().then(() => {
      this.requestData();
      this.onstop?.();
    });
  }
}

let socket: FakeSocket;
let connected = true;
let acknowledge = true;
const received: number[] = [];
class FakeSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static CONNECTING = 0;
  readyState = FakeSocket.CONNECTING;
  bufferedAmount = 0;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
  onerror?: () => void;
  onmessage?: (event: { data: string }) => void;
  index = -1;

  constructor() {
    socket = this;
    void Promise.resolve().then(() => {
      if (!connected) { this.onerror?.(); this.close(1006); return; }
      this.readyState = FakeSocket.OPEN;
      this.onopen?.();
    });
  }
  reply(message: object) {
    void Promise.resolve().then(() => this.onmessage?.({ data: JSON.stringify(message) }));
  }
  send(data: string | ArrayBuffer) {
    if (!connected || this.readyState !== FakeSocket.OPEN) throw new Error('Socket closed');
    if (typeof data === 'string') {
      const msg = JSON.parse(data);
      if (msg.type === 'session_hello') {
        calls.push((msg.is_reconnect ? 'resume ' : 'hello ') + msg.session_id);
        this.reply({ type: 'ack', next_frame_index: received.length });
      }
      if (msg.type === 'audio_frame_meta') this.index = msg.frame_index;
      if (msg.type === 'session_commit') calls.push('commit ' + msg.session_id);
    } else {
      received.push(this.index);
      if (acknowledge) this.reply({ type: 'frame_ack', last_frame_index: this.index });
    }
  }
  close(code = 1000) {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  connected = acknowledge = true;
  creations = produced = 0;
  creation.mockClear();
  startNative.mockClear();
  serverState.mockReset().mockResolvedValue({ status: 'completed', ended_at: new Date().toISOString() });
  stop.mockReset().mockResolvedValue(undefined);
  recover.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessions.clear();
  chunks.clear();
  blobs.clear();
  calls.length = uploads.length = emitted.length = received.length = 0;
});

const note: CreateSessionParams = {
  title: 'Voice note', session_type: 'voice_note', knowledge_session_id: null,
  participants: [], subject: '', agenda: '', location_label: null,
};

async function launch() {
  vi.resetModules();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { protocol: 'http:', host: 'localhost' } }));
  vi.stubGlobal('navigator', { onLine: connected, userAgent: 'test', platform: 'test' });
  const { recorderStore: store } = await import('./recorderStore');
  await store.init();
  return store;
}

async function startLive(params = note) {
  const store = await launch();
  const id = await store.createSession(params);
  await store.startRecording();
  expect(get(store).liveStreamState).toBe('streaming');
  return { store, id };
}

async function reopen(id: string) {
  const store = await launch();
  await store.loadSession(id);
  expect(get(store).currentSession).toEqual(await storage.getSession(id));
  return store;
}

async function outage(ms: number) {
  connected = false;
  window.dispatchEvent(new Event('offline'));
  socket.close(1006);
  await vi.advanceTimersByTimeAsync(ms);
  connected = true;
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(15_000);
}

async function sendCopy(id: string) {
  const store = await reopen(id);
  await store.autoSyncPending();
  await store.reconcileWithServer();
  const session = (await storage.getSession(id))!;
  expect(session).toMatchObject({ status: 'stopped_local', metadata: { replacement_required: true } });
  expect(calls).not.toContain('synced');
  expect(calls).not.toContain('create s2');
  expect(uploads).toHaveLength(0);
  expect(recover).not.toHaveBeenCalled();
  const backup = await storage.getChunksMeta(id);
  expect(backup.length).toBeGreaterThan(0);
  expect(backup.map(b => b.status)).toEqual(emitted.map(() => 'backup_only'));
  const before = calls.length;
  await store.mockUpload(id);
  expect(calls.slice(before)).toEqual([
    'create s2', 'device s2', ...emitted.map((_, i) => 'chunk s2 ' + i), 'stop s2', 'synced',
  ]);
  expect(await Promise.all(uploads.map(c => c.blob.text()))).toEqual(emitted);
  const reopened = await reopen(id);
  expect(get(reopened).currentSession).toMatchObject({ status: 'synced', knowledge_session_id: 's2' });
  expect((await storage.getChunksMeta(id)).map(c => c.status)).toEqual(emitted.map(() => 'uploaded'));
}

const visit: CreateSessionParams = {
  ...note, title: 'Field visit', session_type: 'field_visit',
  visit: { id: '1c2fdf70-dca7-484a-a204-9ce72f230c12', piano: 123 },
};

describe('recording journeys across app restarts', () => {
  it.each([true, false])('delivers the complete visit in order (online at capture: %s)', async online => {
    connected = online;
    const store = await launch();
    const id = await store.createSession(visit);
    await store.startRecording();
    expect(startNative).toHaveBeenCalledWith(expect.objectContaining({ sessionId: id, chunkDurationMs: 30_000 }));
    await vi.advanceTimersByTimeAsync(90_000);
    await store.autoSyncPending();
    expect(calls).toEqual([]);
    await store.stopRecording();
    if (!online) {
      expect(calls).toEqual([]);
      const waiting = await reopen(id);
      expect(get(waiting).currentSession).toMatchObject({ status: 'stopped_local', knowledge_session_id: null });
      expect(get(waiting).chunks.map(c => c.status)).toEqual(['saved', 'saved', 'saved']);
      connected = true;
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
    }
    const order = ['create s1', 'device s1', 'chunk s1 0', 'chunk s1 1', 'chunk s1 2', 'stop s1', 'synced'];
    expect(calls).toEqual(order);
    expect(creation).toHaveBeenCalledWith(expect.objectContaining({
      metadata_json: expect.objectContaining({ sync_surface: 'offline_flush', external_visit: { source: 'pytune', ...visit.visit } }),
    }), id + ':create');
    expect(await Promise.all(uploads.map(c => c.blob.text()))).toEqual(['0', '1', '2']);
    const restart = await reopen(id);
    await restart.autoSyncPending();
    expect(get(restart).currentSession).toMatchObject({
      status: 'synced', duration_ms: 90_000, knowledge_session_id: 's1', device_id: 'dev-s1',
      metadata: { backend_stopped: true, backend_stop_pending: false },
    });
    expect(get(restart).chunks.map(c => c.status)).toEqual(['uploaded', 'uploaded', 'uploaded']);
    expect(calls).toEqual(order);
  });

  it('starts a planned Studio visit on its existing session and keeps that identity', async () => {
    const { store, id } = await startLive({ ...visit, knowledge_session_id: 'planned', planned_session_status: 'ready' });
    await vi.advanceTimersByTimeAsync(12_800);
    await store.stopRecording();
    const restart = await reopen(id);
    await restart.autoSyncPending();
    expect(calls).toEqual(['patch planned', 'device planned', 'start planned', 'hello planned',
      'commit planned', 'stop planned', 'synced']);
    expect(received).toEqual(Array.from({ length: produced }, (_, i) => i));
    expect(get(restart).currentSession).toMatchObject({
      status: 'synced', knowledge_session_id: 'planned', device_id: 'dev-planned', duration_ms: 12_800,
    });
    expect(get(restart).currentSession?.metadata.deferred_visit).not.toBe(true);
    expect(get(restart).chunks.map(c => c.status)).toEqual(['backup_only', 'backup_only']);
  });

  it('keeps the normal live path when all frames are acknowledged', async () => {
    const { store, id } = await startLive();
    await vi.advanceTimersByTimeAsync(12_800);
    expect((await storage.getChunksMeta(id))[0]?.status).toBe('backup_only');
    await store.stopRecording();
    expect(received).toEqual(Array.from({ length: produced }, (_, i) => i));
    expect(calls).toEqual(['create s1', 'device s1', 'hello s1', 'commit s1', 'stop s1', 'synced']);
    expect(uploads).toHaveLength(0);
    const restart = await reopen(id);
    await restart.autoSyncPending();
    expect(get(restart).currentSession).toMatchObject({
      status: 'synced', knowledge_session_id: 's1', device_id: 'dev-s1', duration_ms: 12_800, mode: 'online',
    });
    expect(get(restart).chunks.map(c => c.status)).toEqual(['backup_only', 'backup_only']);
    expect(calls.at(-1)).toBe('synced');
  });

  it('replays the entire 20 s gap in order and receives all acknowledgements', async () => {
    const { store, id } = await startLive();
    await vi.advanceTimersByTimeAsync(3200);
    await outage(20_000);
    await store.stopRecording();
    expect(calls).toEqual(['create s1', 'device s1', 'hello s1', 'resume s1', 'commit s1', 'stop s1', 'synced']);
    expect(received).toEqual(Array.from({ length: produced }, (_, i) => i));
    expect((await storage.getSession(id))?.status).toBe('synced');
  });

  it.each([60_000, 600_000])('never claims success after %i ms offline, then sends the entire backup once', async ms => {
    const { store, id } = await startLive();
    await vi.advanceTimersByTimeAsync(12_800);
    const before = received.length;
    await outage(ms);
    expect(received).toHaveLength(before);
    await store.stopRecording();
    expect(calls).toEqual(['create s1', 'device s1', 'hello s1', 'stop s1']);
    expect((await storage.getSession(id))?.metadata.replacement_reason).toBe('stream_incomplete');
    await sendCopy(id);
    expect(calls).toEqual(['create s1', 'device s1', 'hello s1', 'stop s1', 'create s2', 'device s2',
      ...emitted.map((_, i) => 'chunk s2 ' + i), 'stop s2', 'synced']);
  });

  it('does not trust an open socket without the final frame acknowledgement', async () => {
    const { store, id } = await startLive();
    await vi.advanceTimersByTimeAsync(3200);
    acknowledge = false;
    await vi.advanceTimersByTimeAsync(320);
    const stopping = store.stopRecording();
    await vi.advanceTimersByTimeAsync(16_000);
    await stopping;
    expect(received).toHaveLength(produced);
    expect((await storage.getSession(id))?.metadata.replacement_reason).toBe('stream_incomplete');
    expect(calls).not.toContain('synced');
  });

  it('keeps separate files and continuous chunk times across a pause, even on a failed live session', async () => {
    const { store, id } = await startLive();
    await vi.advanceTimersByTimeAsync(6400);
    await store.pauseRecording();
    await vi.advanceTimersByTimeAsync(7000);
    await store.resumeRecording();
    await vi.advanceTimersByTimeAsync(6400);
    socket.reply({ type: 'fatal', code: 'realtime_resume_unavailable' });
    await vi.advanceTimersByTimeAsync(0);
    await store.stopRecording();
    const backup = await storage.getChunksMeta(id);
    expect(backup.length).toBeGreaterThanOrEqual(2);
    let end = 0;
    for (const [index, chunk] of backup.entries()) {
      expect(chunk).toMatchObject({ chunk_index: index, status: 'backup_only', start_ms: end });
      expect(chunk.end_ms).toBeGreaterThan(end);
      end = chunk.end_ms;
    }
    expect(end).toBe(12_800);
    await sendCopy(id);
  });

  it('requires a gesture before replacing a live session cancelled by a person', async () => {
    const { store, id } = await startLive();
    const { ApiError } = await import('$lib/auth/api');
    serverState.mockResolvedValue({ status: 'cancelled', cancel_reason: 'user', ended_at: null });
    stop.mockRejectedValueOnce(new ApiError(409, 'Session cancelled', false, 'session_cancelled'));
    await vi.advanceTimersByTimeAsync(3200);
    await store.stopRecording();
    expect(stop).toHaveBeenCalledWith('s1', 'dev-s1');
    expect(serverState).toHaveBeenCalledWith('s1');
    await sendCopy(id);
  });
});
