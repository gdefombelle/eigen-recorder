<script lang="ts">
  import type { AudioChunkMetadata } from '$lib/recorder/types';
  import { deriveUploadQueue } from './uploadQueueStatus.logic';
  import { formatBytes } from '$lib/recorder/utils';

  import { t, langStore } from '$lib/i18n/index';

  let { chunks, totalSizeBytes, state, audioLoss = false, onMockUpload = null, attachmentCount = 0, onattachments = null }: {
    chunks: AudioChunkMetadata[];
    totalSizeBytes: number;
    state: string;
    audioLoss?: boolean;
    onMockUpload?: (() => void) | null;
    /** Number of attachments on this record; the stat is hidden at 0. */
    attachmentCount?: number;
    /** Tapping the attachment stat opens the list. */
    onattachments?: (() => void) | null;
  } = $props();

  let attachmentsLabel = $derived.by(() => { $langStore; return t().attachments.statLabel; });

  let { realChunks, uploaded, pending, isSynced } = $derived(deriveUploadQueue(chunks, state));
</script>

<div class="queue-status">
  <div class="stats-row">
    <div class="stat">
      <span class="stat-val">{chunks.length}</span>
      <span class="stat-key">local files</span>
    </div>
    <div class="stat-sep">·</div>
    <div class="stat">
      <span class="stat-val">{formatBytes(totalSizeBytes)}</span>
      <span class="stat-key">on device</span>
    </div>
    {#if attachmentCount > 0}
      <div class="stat-sep">·</div>
      <button type="button" class="stat stat-btn" onclick={() => onattachments?.()} disabled={!onattachments}>
        <span class="stat-val attach-val">{attachmentCount}</span>
        <span class="stat-key">{attachmentsLabel}</span>
      </button>
    {/if}
    {#if !audioLoss && !isSynced && realChunks.length > 0}
      <div class="stat-sep">·</div>
      <div class="stat">
        <span class="stat-val">{uploaded}/{realChunks.length}</span>
        <span class="stat-key">envoyé</span>
      </div>
    {/if}
  </div>

  {#if !audioLoss && pending > 0 && !isSynced}
    <div class="not-uploaded">
      <span class="warn-icon">⚠</span>
      <span>{t().recorder.audioLocal(pending)}</span>
    </div>
  {/if}
</div>
<!-- Note: the "✓ Synced" and "Syncing…" badges are intentionally NOT rendered
     here — RecorderMiniK7's post-actions block handles those states. This
     component is responsible only for file stats and the pending-chunks warning. -->

<style>
  .queue-status {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
  }

  .stats-row {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
  }

  .stat {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .stat-val {
    font-size: 1.1rem;
    font-weight: 700;
    font-family: var(--font-mono);
    color: var(--text);
  }
  .stat-key {
    font-size: 0.6rem;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .stat-btn { background: none; border: none; padding: 0; cursor: pointer; font-family: inherit; -webkit-tap-highlight-color: transparent; }
  .stat-btn:disabled { cursor: default; }
  .attach-val { color: var(--ev-blue); }
  .stat-sep { color: var(--text-subtle); font-size: 1.2rem; }

  .sync-badge {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: 0.75rem;
    font-weight: 600;
    padding: var(--sp-2) var(--sp-3);
    border-radius: var(--r);
    letter-spacing: 0.03em;
  }
  .synced    { background: var(--green-dim); color: var(--green); }
  .uploading { background: var(--bg-3); color: var(--blue-bright); }

  .not-uploaded {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--orange);
    background: #1a0a00;
    border: 1px solid #451a03;
    border-radius: var(--r);
    padding: var(--sp-2) var(--sp-3);
    flex-wrap: wrap;
  }
  .warn-icon { font-size: 0.9rem; }

  .spinner {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid var(--blue-bright);
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
</style>
