import { isIOS } from '$lib/platform';
import { importNativeChunks } from './nativeChunks';
import { needsUpload, type AudioChunkMetadata, type LocalKnowledgeSession } from './types';
import { offlineStorage } from './offlineStorage';

// Metadata only. A WebSocket backup is not a timeline of the local recording.
function repairedSession(session: LocalKnowledgeSession, chunks: AudioChunkMetadata[]): LocalKnowledgeSession | undefined {
  if (!chunks.length || chunks.some(c => c.status === 'backup_only')) return;
  const duration = chunks.reduce((end, c) => Math.max(end, c.end_ms), 0);
  const interrupted = session.status === 'recording_offline' || session.status === 'paused';
  if (!interrupted) {
    if (session.status !== 'synced' && session.status !== 'mock_synced') return;
    if (!chunks.some(needsUpload)) {
      if (!session.duration_ms && duration > 0) return { ...session, duration_ms: duration };
      return;
    }
  }

  const latest = chunks.reduce((a, b) => Date.parse(a.saved_at) >= Date.parse(b.saved_at) ? a : b);
  // An old snapshot cannot prove consent to resume an upload to an existing server id.
  const { backend_stop_pending, backend_stopped, backend_stop_issue, ...metadata } = session.metadata;
  return {
    ...session, metadata, status: 'stopped_local',
    duration_ms: interrupted || !session.duration_ms ? duration : session.duration_ms,
    ended_at: session.ended_at ?? latest.saved_at,
  };
}

export async function repairSessions(isBusy: (id: string) => boolean): Promise<void> {
  for (const { local_session_id: id, status } of await offlineStorage.getAllSessions()) {
    if (isBusy(id) || !['recording_offline', 'paused', 'synced', 'mock_synced'].includes(status)) continue;
    let failed: number[] = [];
    if ((status === 'recording_offline' || status === 'paused') && isIOS()) {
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
