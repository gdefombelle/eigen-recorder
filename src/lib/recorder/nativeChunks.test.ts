import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importNativeChunks, restoreNativeAudio } from './nativeChunks';
import { offlineStorage } from './offlineStorage';
import { repairSessions } from './sessionRepair';
import type { AudioChunkMetadata, LocalKnowledgeSession } from './types';

const saved = new Map<string, AudioChunkMetadata>();
const blobs = new Map<string, Blob>();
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
  blobs.clear();
  session = {
    local_session_id: 'id', status: 'recording_offline', duration_ms: 0, ended_at: null,
    metadata: { recorded_offline: true, device_name: 'phone', native_capture: true },
  } as LocalKnowledgeSession;
  list.mockResolvedValue({ chunks: files });
  read.mockImplementation(async ({ index }) => ({ base64: btoa(String(index)) }));
  vi.spyOn(offlineStorage, 'getSession').mockImplementation(async () => structuredClone(session));
  vi.spyOn(offlineStorage, 'getAllSessions').mockImplementation(async () => [structuredClone(session)]);
  vi.spyOn(offlineStorage, 'saveSession').mockImplementation(async s => { session = structuredClone(s); });
  vi.spyOn(offlineStorage, 'getChunksMeta').mockImplementation(async () =>
    structuredClone([...saved.values()].sort((a, b) => a.chunk_index - b.chunk_index)));
  vi.spyOn(offlineStorage, 'getChunkBlob').mockImplementation(async id => blobs.get(id));
  vi.spyOn(offlineStorage, 'saveChunk').mockImplementation(async (meta, data) => {
    expect(await data.text()).toBe(String(meta.chunk_index));
    saved.set(meta.local_chunk_id, structuredClone(meta));
    blobs.set(meta.local_chunk_id, data);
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

describe('restoring local audio before sending', () => {
  beforeEach(() => {
    session.status = 'stopped_local';
    session.metadata.send_on_gesture = true;
  });

  it('restores a missing blob to the original row, preserving earlier acknowledgments and consent', async () => {
    await importNativeChunks('id');
    saved.get('id:native:0')!.status = 'uploaded';
    blobs.delete('id:native:1');
    session.metadata.audio_missing = true;
    read.mockClear();
    const restored = await restoreNativeAudio(session);
    expect(read).toHaveBeenCalledExactlyOnceWith({ sessionId: 'id', index: 1 });
    expect(await (await offlineStorage.getChunkBlob('id:native:1'))?.text()).toBe('1');
    expect((await offlineStorage.getChunksMeta('id')).map(c => c.status)).toEqual(['uploaded', 'saved', 'saved']);
    expect(restored.metadata.audio_missing).toBeUndefined();
    expect(restored.metadata.send_on_gesture).toBe(true);
    expect(session.metadata.audio_missing).toBe(true);
    expect(offlineStorage.saveSession).not.toHaveBeenCalled();
  });

  it('restores a failed last write, its duration and its missing index', async () => {
    await importNativeChunks('id', { index: 0 });
    await importNativeChunks('id', { index: 1 });
    session.duration_ms = 60000;
    Object.assign(session.metadata, { audio_write_failed: true, native_failed_indexes: [2] });
    const restored = await restoreNativeAudio(session);
    expect(restored.duration_ms).toBe(90000);
    expect(restored.metadata.audio_write_failed).toBeUndefined();
    expect(restored.metadata.native_failed_indexes).toBeUndefined();
    expect(await offlineStorage.getChunksMeta('id')).toHaveLength(3);
  });

  it('requires evidence of recovery for older captures without a failed index', async () => {
    delete session.metadata.native_capture;
    session.metadata.audio_write_failed = true;
    session.duration_ms = 90000;
    await importNativeChunks('id', { index: 0 });
    list.mockResolvedValueOnce({ chunks: files.slice(0, 2) });
    expect(await restoreNativeAudio(session)).toBe(session);
    expect((await restoreNativeAudio(session)).metadata.audio_write_failed).toBeUndefined();
  });

  it.each([
    { reason: 'native recorder lost audio', native_write_failed: true, native_failed_indexes: [2] },
    { reason: 'absent index', native_failed_indexes: [3] },
    { reason: 'unreadable manifest', native_failed_indexes: [-1] },
    { reason: 'unknown duration and indexes on an old capture' },
  ])('keeps the warning when there is insufficient evidence ($reason)', async ({ reason, ...flags }) => {
    Object.assign(session.metadata, { audio_write_failed: true, ...flags });
    expect(await restoreNativeAudio(session)).toBe(session);
    expect(await offlineStorage.getChunksMeta('id')).toHaveLength(3);
  });

  it('does not trust an empty manifest, a hole, or missing bytes after a write', async () => {
    session.metadata.audio_missing = true;
    list.mockResolvedValueOnce({ chunks: [] });
    expect(await restoreNativeAudio(session)).toBe(session);
    list.mockResolvedValueOnce({ chunks: [files[0], files[2]] });
    expect(await restoreNativeAudio(session)).toBe(session);
    vi.mocked(offlineStorage.saveChunk).mockImplementationOnce(async meta => {
      saved.set(meta.local_chunk_id, meta);
    });
    expect(await restoreNativeAudio(session)).toBe(session);
    expect(await offlineStorage.getChunkBlob('id:native:1')).toBeUndefined();
  });

  it('keeps the warning on a failed disk read without blocking the next attempt', async () => {
    session.metadata.audio_missing = true;
    list.mockRejectedValueOnce(new Error('bridge unavailable'));
    expect(await restoreNativeAudio(session)).toBe(session);
    read.mockRejectedValueOnce(new Error('unreadable file'));
    expect(await restoreNativeAudio(session)).toBe(session);
    expect((await restoreNativeAudio(session)).metadata.audio_missing).toBeUndefined();
  });
});
