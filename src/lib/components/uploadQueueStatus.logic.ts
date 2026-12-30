/**
 * Pure logic extracted from UploadQueueStatus.svelte for unit testing.
 *
 * The Svelte component uses $derived to compute these values at runtime;
 * this file re-exposes the same derivations as plain functions so tests
 * can run without a browser or Svelte runtime.
 */

import { needsUpload, type AudioChunkMetadata, type SessionMetadata } from '$lib/recorder/types';

// The upload count alone cannot show whether a missing recording was sent in part.
export function hasAudioLoss(metadata?: SessionMetadata): boolean {
  return !!(metadata?.audio_write_failed || metadata?.audio_missing || metadata?.audio_incomplete);
}

export interface UploadQueueDerived {
  /** Chunks that were actually meant for /audio-chunks (excludes backup_only). */
  realChunks:  AudioChunkMetadata[];
  /** Count of realChunks with status 'uploaded'. */
  uploaded:    number;
  /** Count of real chunks still awaiting acknowledgement. */
  pending:     number;
  /**
   * True when the session is confirmed synced to EigenVertex:
   * - 'synced'      → POST /stop returned 2xx in stream mode
   * - 'mock_synced' → offline flush completed
   */
  isSynced:    boolean;
  isUploading: boolean;
}

export function deriveUploadQueue(
  chunks: AudioChunkMetadata[],
  state:  string,
): UploadQueueDerived {
  const realChunks  = chunks.filter((c) => c.status !== 'backup_only');
  const uploaded    = realChunks.filter((c) => c.status === 'uploaded').length;
  const pending     = realChunks.filter(needsUpload).length;
  const isSynced    = pending === 0 && (state === 'mock_synced' || state === 'synced');
  const isUploading = state === 'mock_uploading';
  return { realChunks, uploaded, pending, isSynced, isUploading };
}
