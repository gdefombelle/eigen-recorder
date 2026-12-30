import { EigenAudio } from '$lib/plugins/eigenAudio';
import { offlineStorage } from './offlineStorage';
import type { AudioChunkMetadata } from './types';

interface ImportOptions {
  index?: number;
  onStored?: (chunk: AudioChunkMetadata) => void;
  isBusy?: () => boolean;
  restoreMissing?: boolean;
}

interface ImportResult {
  failed: number[];
  endMs: number;
}

// One reader per session. A queued notification retains an index, never a Blob.
// Rescan after the previous writer commits, including when a stop overtakes a notification.
const readers = new Map<string, Promise<ImportResult>>();

export function importNativeChunks(id: string, options: ImportOptions = {}): Promise<ImportResult> {
  const run = () => readIntoStorage(id, options);
  const previous = readers.get(id);
  const next = (previous ? previous.then(run, run) : run()).finally(() => {
    if (readers.get(id) === next) readers.delete(id);
  });
  readers.set(id, next);
  return next;
}

async function readIntoStorage(id: string, options: ImportOptions): Promise<ImportResult> {
  const result: ImportResult = { failed: [], endMs: 0 };
  if (options.isBusy?.()) return result;
  const manifest = await EigenAudio.listChunks({ sessionId: id });
  if (manifest.writeFailed) result.failed.push(-1);
  const existing = new Map((await offlineStorage.getChunksMeta(id)).map(c => [c.chunk_index, c]));
  const entries = manifest.chunks.sort((a, b) => a.index - b.index);
  for (const file of entries) {
    if (options.isBusy?.()) break;
    if (options.index !== undefined && file.index !== options.index) continue;
    const { index, endMs } = file;
    result.endMs = Math.max(result.endMs, endMs);
    const saved = existing.get(index);
    try {
      if (saved && (!options.restoreMissing || await offlineStorage.getChunkBlob(saved.local_chunk_id))) continue;
      const { base64 } = await EigenAudio.readChunk({ sessionId: id, index });
      const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
      if (!bytes.length || bytes.length !== file.sizeBytes) throw new Error('Unreadable chunk');
      const meta: AudioChunkMetadata = saved ?? {
        local_chunk_id: id + ':native:' + index, local_session_id: id, chunk_index: index,
        start_ms: file.startMs, end_ms: endMs, mime_type: file.mimeType, size_bytes: bytes.length,
        saved_at: new Date().toISOString(), uploaded_at: null, status: 'saved',
      };
      if (options.isBusy?.()) break;
      await offlineStorage.saveChunk(meta, new Blob([bytes], { type: meta.mime_type }));
      existing.set(index, meta);
      if (!saved) options.onStored?.(meta);
    } catch {
      result.failed.push(index);
    }
  }
  return result;
}
