import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importNativeChunks } from './nativeChunks';
import { offlineStorage } from './offlineStorage';
import { repairSessions } from './sessionRepair';
import type { AudioChunkMetadata, LocalKnowledgeSession } from './types';

const saved = new Map<string, AudioChunkMetadata>();
const list = vi.fn();
const read = vi.fn();
const remove = vi.fn();
const drop = vi.fn();
vi.mock('$lib/platform', () => ({ isIOS: () => true }));
vi.mock('$lib/plugins/eigenAudio', () => ({
  EigenAudio: {
    listChunks: (...args: unknown[]) => list(...args),
    readChunk: (...args: unknown[]) => read(...args),
    deleteChunks: (...args: unknown[]) => remove(...args),
  },
}));
vi.mock('idb', () => ({
  openDB: async () => ({ transaction: () => ({ objectStore: () => ({ delete: drop }), done: Promise.resolve() }) }),
}));

const files = [0, 1, 2].map(index => ({
  index, startMs: 30000 * index, endMs: 30000 * (index + 1), mimeType: 'audio/mp4', sizeBytes: 1, isStereo: false,
}));
let session: LocalKnowledgeSession;

beforeEach(() => {
  vi.clearAllMocks();
  saved.clear();
  session = {
    local_session_id: 'id', status: 'recording_offline', duration_ms: 0, ended_at: null,
    metadata: { recorded_offline: true, device_name: 'phone', native_capture: true },
  } as LocalKnowledgeSession;
  list.mockResolvedValue({ chunks: files });
  read.mockImplementation(async ({ index }) => ({ base64: btoa(String(index)) }));
  vi.spyOn(offlineStorage, 'getSession').mockImplementation(async () => structuredClone(session));
  vi.spyOn(offlineStorage, 'getAllSessions').mockImplementation(async () => [structuredClone(session)]);
  vi.spyOn(offlineStorage, 'saveSession').mockImplementation(async s => { session = structuredClone(s); });
  vi.spyOn(offlineStorage, 'getChunksMeta').mockImplementation(async () => structuredClone([...saved.values()]));
  vi.spyOn(offlineStorage, 'saveChunk').mockImplementation(async (meta, data) => {
    expect(await data.text()).toBe(String(meta.chunk_index));
    saved.set(meta.local_chunk_id, structuredClone(meta));
  });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('native manifest import', () => {
  it('serializes an event, a duplicate event and stop, reading one file at a time', async () => {
    const onStored = vi.fn();
    const jobs = [
      importNativeChunks('id', { index: 0, onStored }),
      importNativeChunks('id', { index: 0, onStored }),
      importNativeChunks('id', { onStored }),
    ];
    expect((await Promise.all(jobs))[2]).toEqual({ failed: [], endMs: 90000 });
    expect(read.mock.calls.map(([arg]) => arg.index)).toEqual([0, 1, 2]);
    expect(onStored).toHaveBeenCalledTimes(3);
    expect(offlineStorage.saveChunk).toHaveBeenCalledTimes(3);
    expect(vi.mocked(offlineStorage.saveChunk).mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[1]);
  });

  it('recovers missing notifications from disk before startup repair, preserving manual mode', async () => {
    session.status = 'paused';
    session.metadata.send_on_gesture = true;
    await importNativeChunks('id', { index: 0 });
    await repairSessions(() => false);
    expect(await offlineStorage.getSession('id')).toMatchObject({
      status: 'stopped_local', duration_ms: 90000, metadata: { send_on_gesture: true },
    });
    expect(await offlineStorage.getChunksMeta('id')).toHaveLength(3);
    await repairSessions(() => false);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not inspect a live capture', async () => {
    await repairSessions(() => true);
    expect(list).not.toHaveBeenCalled();
    expect(offlineStorage.saveSession).not.toHaveBeenCalled();
  });

  it('reports an unreadable file and preserves both neighbours', async () => {
    read.mockImplementation(async ({ index }) => {
      if (index === 1) throw new Error('unreadable');
      return { base64: btoa(String(index)) };
    });
    await repairSessions(() => false);
    expect(session.metadata).toMatchObject({ audio_write_failed: true, native_failed_indexes: [1] });
    expect((await offlineStorage.getChunksMeta('id')).map(c => c.chunk_index)).toEqual([0, 2]);
  });

  it('deletes only the specified native directory when the session is deleted', async () => {
    vi.spyOn(offlineStorage, 'getAttachmentsBySession').mockResolvedValue([]);
    await offlineStorage.deleteSession('id');
    expect(drop).toHaveBeenCalledWith('id');
    expect(remove).toHaveBeenCalledExactlyOnceWith({ sessionId: 'id' });
  });
});
