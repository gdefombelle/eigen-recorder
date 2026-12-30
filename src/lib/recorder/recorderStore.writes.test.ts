import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { AudioChunkMetadata, LocalKnowledgeSession } from './types';

const sessions = new Map<string, LocalKnowledgeSession>();
const chunks = new Map<string, { meta: AudioChunkMetadata; blob: Blob }>();
let rejectedIndex: number | undefined;
let native: boolean;
let emit: (blob: Blob, index: number, start: number, end: number) => void;

// Like IndexedDB, reads must not share references with the store. A slow
// first write also tests that awaiting just the last callback isn't enough.
const storage = {
  async saveSession(session: LocalKnowledgeSession) {
    sessions.set(session.local_session_id, structuredClone(session));
  },
  async getSession(id: string) { return structuredClone(sessions.get(id)); },
  async getAllSessions() { return structuredClone([...sessions.values()]); },
  async saveChunk(meta: AudioChunkMetadata, blob: Blob) {
    await new Promise(resolve => setTimeout(resolve, meta.chunk_index === 0 ? 50 : 10));
    if (meta.chunk_index === rejectedIndex) throw new DOMException('Full', 'QuotaExceededError');
    chunks.set(meta.local_chunk_id, structuredClone({ meta, blob }));
  },
  async getChunksMeta(id: string) {
    return structuredClone([...chunks.values()].map(c => c.meta)
      .filter(c => c.local_session_id === id).sort((a, b) => a.chunk_index - b.chunk_index));
  },
  async getChunkBlob(id: string) { return structuredClone(chunks.get(id)?.blob); },
};

class Capture {
  onChunk!: typeof emit;
  onStop?: () => void;
  async start() { emit = this.onChunk; }
  getElapsedMs() { return 12_800; }
  getMicLevel() { return 0; }
}
let capture: Native;
class Native extends Capture {
  constructor() { super(); capture = this; }
  onInterrupted?: () => void;
  onAutoResumed?: () => void;
  pause = vi.fn();
  resume = vi.fn().mockRejectedValue(new Error('busy'));
  mimeType = 'audio/x-caf';
  async stop() {
    // All callbacks fire together at native stop, without awaiting their writes.
    this.onChunk(new Blob(['a']), 0, 0, 5000);
    this.onChunk(new Blob(['b']), 1, 5000, 10000);
    this.onChunk(new Blob(['c']), 2, 10000, 12800);
    this.onStop?.();
  }
}
class Web extends Capture {
  mimeType = 'audio/webm';
  stop() {
    this.onChunk(new Blob(['last']), 0, 0, 12800);
    this.onStop?.();
  }
}

vi.mock('./offlineStorage', () => ({ offlineStorage: storage }));
vi.mock('$lib/platform', () => ({ isNative: () => native, isIOS: () => false }));
vi.mock('./audioEngine', () => ({ getAudioEngine: () => native ? 'native' : 'web' }));
vi.mock('./nativeAudioRecorder', () => ({ NativeAudioRecorder: Native }));
vi.mock('./audioRecorder', () => ({ AudioRecorder: Web, getSupportedMimeType: () => 'audio/webm' }));
vi.mock('$lib/auth/auth', () => ({
  getUser: vi.fn(), isAuthenticated: () => false, authStore: { subscribe: vi.fn() },
}));
vi.mock('./pcmCapture', () => ({ PcmCapture: vi.fn() }));
vi.mock('./liveStreamClient', () => ({ LiveStreamClient: vi.fn() }));
vi.mock('./chunkQueue', () => ({ chunkQueue: {} }));
vi.mock('./mockRecorderApi', () => ({ mockRecorderApi: {} }));

function ready(id: string): LocalKnowledgeSession {
  return {
    local_session_id: id, knowledge_session_id: 'server-' + id, remote_session_id: null,
    device_id: 'device', room_id: null, title: 'Note', session_type: 'voice_note',
    mode: 'online', subject: '', agenda: '', participants: [], location_label: null,
    created_at: new Date().toISOString(), started_at: null, ended_at: null,
    status: 'ready', duration_ms: 0, metadata: { recorded_offline: false, device_name: 'test' },
  };
}

async function start(engine: 'native' | 'web') {
  vi.resetModules();
  vi.stubGlobal('navigator', { onLine: false, userAgent: 'test', platform: 'test' });
  native = engine === 'native';
  const { recorderStore: store } = await import('./recorderStore');
  vi.useFakeTimers();
  await storage.saveSession(ready('one'));
  await store.loadSession('one');
  store.setSyncMode('stream'); // Created online, now offline, with a pending server stop.
  await store.startRecording();
  return store;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessions.clear();
  chunks.clear();
  rejectedIndex = undefined;
});

async function savedAudio(id: string) {
  const metas = await storage.getChunksMeta(id);
  return Promise.all(metas.map(async meta => (await storage.getChunkBlob(meta.local_chunk_id))?.text()));
}

describe('stop waits for local audio', () => {
  it.each(['native', 'web'] as const)('persists the finished %s session after the final writes', async engine => {
    const store = await start(engine);
    const stop = store.stopRecording();
    await vi.advanceTimersByTimeAsync(30);
    expect((await storage.getSession('one'))?.ended_at).toBeNull();
    expect(get(store).state).toBe('stopping');
    await vi.advanceTimersByTimeAsync(100);
    await stop;

    expect(await savedAudio('one')).toEqual(native ? ['a', 'b', 'c'] : ['last']);
    expect(await storage.getSession('one')).toMatchObject({
      status: 'stopped_local', duration_ms: 12800, ended_at: expect.any(String),
      metadata: { mime_type: native ? 'audio/x-caf' : 'audio/webm', backend_stop_pending: true },
    });
  });

  it('keeps the interrupted screen and Stop available when a manual retry is refused', async () => {
    const store = await start('native');
    capture.onInterrupted!();
    await store.resumeRecording();
    expect(get(store)).toMatchObject({ state: 'paused', wasInterrupted: true, elapsedMs: 12_800 });
    capture.onAutoResumed!();
    expect(get(store)).toMatchObject({ state: 'recording_offline', wasInterrupted: false });
    capture.onInterrupted!();
    const stop = store.stopRecording();
    await vi.advanceTimersByTimeAsync(100);
    await stop;
    const saved = (await storage.getSession('one'))!;
    expect(saved.status).toBe('stopped_local');
    expect(saved.metadata.audio_write_failed).not.toBe(true);
    expect(await savedAudio('one')).toEqual(['a', 'b', 'c']);
  });

  it('forwards a pause during recovery and ignores a stale automatic resume', async () => {
    const store = await start('native');
    capture.onInterrupted!();
    await store.pauseRecording();
    expect(capture.pause).toHaveBeenCalledOnce();
    capture.onAutoResumed!();
    expect(get(store)).toMatchObject({ state: 'paused', wasInterrupted: false });
  });

  it('prevents a delayed callback from reverting the finished session or writing into the next one', async () => {
    const store = await start('native');
    const stop = store.stopRecording();
    await vi.advanceTimersByTimeAsync(100);
    await stop;
    const finished = await storage.getSession('one');
    const next = ready('two');
    await storage.saveSession(next);

    emit(new Blob(['late']), 3, 12800, 13000);
    await store.loadSession('two');
    emit(new Blob(['later']), 4, 13000, 13200);
    await vi.advanceTimersByTimeAsync(100);

    expect(await storage.getSession('one')).toEqual(finished);
    expect(await storage.getSession('two')).toEqual(next);
    expect(await savedAudio('two')).toEqual([]);
    expect(get(store)).toMatchObject({ currentSession: next, state: 'ready', chunks: [], totalSizeBytes: 0 });
  });

  it('finishes with a persistent warning and keeps the other chunks when storage fills up', async () => {
    const store = await start('native');
    rejectedIndex = 1;
    const stop = store.stopRecording();
    await vi.advanceTimersByTimeAsync(100);
    await stop;

    expect(await savedAudio('one')).toEqual(['a', 'c']);
    expect(await storage.getSession('one')).toMatchObject({
      status: 'stopped_local', duration_ms: 12800, ended_at: expect.any(String),
      metadata: { audio_write_failed: true },
    });
    expect(get(store).currentSession?.metadata.audio_write_failed).toBe(true);
  });
});
