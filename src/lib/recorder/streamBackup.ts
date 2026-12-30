import { getSupportedMimeType } from './audioRecorder';
import { offlineStorage } from './offlineStorage';
import type { AudioChunkMetadata } from './types';
import { generateLocalId } from './utils';

// One timeline per capture. The MediaRecorder itself changes after each pause.
// Independent containers stay separate for playback and server-side assembly.
export class StreamBackup {
  private part: { recorder: MediaRecorder; stopped: Promise<void>; until?: number } | undefined;
  private writing = Promise.resolve();
  private index = 0;
  private endMs = 0;
  failed = false;
  mimeType = '';

  constructor(
    private readonly id: string,
    private readonly elapsedMs: () => number,
    private readonly onStored: (chunk: AudioChunkMetadata) => void,
  ) {}

  start(stream: MediaStream | null) {
    const mimeType = getSupportedMimeType();
    if (!mimeType || !stream) { this.failed = true; return; }
    try {
      const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 96_000, mimeType });
      const stopped = new Promise<void>(resolve => { recorder.onstop = () => resolve(); });
      const part = this.part = { recorder, stopped, until: undefined as number | undefined };
      this.mimeType = recorder.mimeType || mimeType;
      recorder.onerror = () => { this.failed = true; };
      recorder.ondataavailable = ({ data }) => {
        if (!data?.size) return;
        const end = Math.max(this.endMs, part.until ?? this.elapsedMs());
        const meta: AudioChunkMetadata = {
          local_chunk_id: generateLocalId(), local_session_id: this.id, chunk_index: this.index++,
          start_ms: this.endMs, end_ms: end, mime_type: data.type || this.mimeType, size_bytes: data.size,
          saved_at: new Date().toISOString(), uploaded_at: null, status: 'backup_only',
        };
        this.endMs = end;
        this.writing = this.writing.then(async () => {
          await offlineStorage.saveChunk(meta, data);
          this.onStored(meta);
        }).catch(() => { this.failed = true; });
      };
      recorder.start(10_000);
    } catch {
      this.part = undefined;
      this.failed = true;
    }
  }

  async finish(): Promise<void> {
    const part = this.part;
    if (part) {
      part.until = this.elapsedMs();
      try {
        if (part.recorder.state !== 'inactive') part.recorder.stop();
        // The last dataavailable is queued before the stop event, even after track teardown.
        await part.stopped;
      } catch {
        this.failed = true;
      }
      this.part = undefined;
    }
    await this.writing;
  }
}
