import { EigenAudio } from '$lib/plugins/eigenAudio';
import { offlineStorage } from './offlineStorage';
import type { AudioChunkMetadata, LocalKnowledgeSession } from './types';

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
      if (saved) {
        if (!options.restoreMissing) continue;
        const blob = await offlineStorage.getChunkBlob(saved.local_chunk_id);
        if (blob?.size && blob.size === saved.size_bytes) continue;
        if (saved.size_bytes !== file.sizeBytes) throw new Error('Native chunk size changed');
      }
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

// Return a new record only when storage proves the whole capture is available.
// The caller owns session writes and the decision to retry an upload.
export async function restoreNativeAudio(session: LocalKnowledgeSession): Promise<LocalKnowledgeSession> {
  const { local_session_id: id, metadata } = session;
  if (metadata.stream_capture || (!metadata.audio_missing && !metadata.audio_write_failed)) return session;
  try {
    let added = false;
    const { failed, endMs } = await importNativeChunks(id, {
      restoreMissing: true, onStored: () => { added = true; },
    });
    // Salvage readable neighbours even when the recorder itself lost audio.
    if (failed.length || metadata.native_write_failed || !(endMs > 0)) return session;
    const chunks = await offlineStorage.getChunksMeta(id);
    const expected = metadata.native_failed_indexes ?? [];
    if (!chunks.length || expected.some(index => chunks[index]?.chunk_index !== index)) return session;
    // E1 didn't identify failed writes. A nonempty directory alone cannot
    // prove the last file was saved. Require a recovered row and a known end.
    if (metadata.audio_write_failed && !expected.length && (!added || !session.duration_ms)) return session;

    let duration = 0;
    for (const [index, chunk] of chunks.entries()) {
      if (chunk.chunk_index !== index || chunk.status === 'backup_only') return session;
      const blob = await offlineStorage.getChunkBlob(chunk.local_chunk_id);
      if (!blob?.size || blob.size !== chunk.size_bytes) return session;
      duration = Math.max(duration, chunk.end_ms);
    }
    if (duration < session.duration_ms || duration <= 0) return session;
    const { audio_missing, audio_write_failed, native_failed_indexes, native_write_failed, audio_incomplete, omitted_chunk_indexes, ...rest } = metadata;
    return { ...session, duration_ms: duration, metadata: rest };
  } catch {
    // Bridge or storage unavailable: preserve the warning and manual-only path.
    return session;
  }
}
