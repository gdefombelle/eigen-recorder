import { isIOS } from '$lib/platform';
import { importNativeChunks } from './nativeChunks';
import { outstandingAudio, type AudioChunkMetadata, type LocalKnowledgeSession } from './types';
import { offlineStorage } from './offlineStorage';

function repairedSession(session: LocalKnowledgeSession, chunks: AudioChunkMetadata[]): LocalKnowledgeSession | undefined {
  const duration = chunks.reduce((end, c) => Math.max(end, c.end_ms), 0);
  const interrupted = session.status === 'recording_offline' || session.status === 'paused';
  const latest = chunks.reduce<string | null>((date, c) =>
    !date || Date.parse(c.saved_at) > Date.parse(date) ? c.saved_at : date, null);
  const live = session.metadata.stream_capture || chunks.some(c => c.status === 'backup_only');
  if ((interrupted && live) || session.metadata.server_partial) {
    return {
      ...session, status: 'stopped_local', duration_ms: session.duration_ms || duration,
      ended_at: session.ended_at ?? latest,
      metadata: {
        ...session.metadata, server_partial: true, replacement_required: true,
        replacement_reason: 'stream_incomplete', backend_stop_pending: false,
        ...(!chunks.length ? { audio_missing: true } : {}),
      },
    };
  }
  if (!chunks.length || live) return;
  if (!interrupted) {
    if (session.status !== 'synced' && session.status !== 'mock_synced') return;
    if (!chunks.some(c => outstandingAudio(session, c))) {
      if (!session.duration_ms && duration > 0) return { ...session, duration_ms: duration };
      return;
    }
  }

  // An old snapshot cannot prove consent to resume an upload to an existing server id.
  const { backend_stop_pending, backend_stopped, backend_stop_issue, ...metadata } = session.metadata;
  return {
    ...session, metadata, status: 'stopped_local',
    duration_ms: interrupted || !session.duration_ms ? duration : session.duration_ms,
    ended_at: session.ended_at ?? latest,
  };
}

export async function repairSessions(isBusy: (id: string) => boolean): Promise<void> {
  for (const { local_session_id: id, status, metadata } of await offlineStorage.getAllSessions()) {
    const partial = status === 'stopped_local' && metadata.server_partial && !metadata.replacement_required;
    if (isBusy(id) || (!partial && !['recording_offline', 'paused', 'synced', 'mock_synced'].includes(status))) continue;
    let failed: number[] = [];
    if ((status === 'recording_offline' || status === 'paused') && !metadata.stream_capture && isIOS()) {
      try {
        ({ failed } = await importNativeChunks(id, { isBusy: () => isBusy(id) }));
      } catch {
        // Keep the rest of the archive available even if this manifest is unreadable.
        failed = [-1];
      }
    }
    const chunks = await offlineStorage.getChunksMeta(id);
    const current = await offlineStorage.getSession(id);
    if (!current || isBusy(id)) continue;
    const repaired = repairedSession(current, chunks);
    if (failed.length) {
      const session = repaired ?? current;
      await offlineStorage.saveSession({
        ...session, status: 'stopped_local',
        metadata: { ...session.metadata, audio_write_failed: true, native_failed_indexes: failed },
      });
    } else if (repaired) await offlineStorage.saveSession(repaired);
  }
}
