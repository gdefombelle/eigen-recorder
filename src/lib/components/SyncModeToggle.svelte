<!-- SyncModeToggle — shown in ready state before pressing REC -->
<script lang="ts">
  import type { SyncMode } from '$lib/recorder/types';
  import { langStore, t } from '$lib/i18n/index';
  import { authStore } from '$lib/auth/auth';
  import { goto } from '$app/navigation';

  let { mode = 'local', online = true, deferredVisit = false, onchange }: {
    mode?: SyncMode;
    online?: boolean;
    deferredVisit?: boolean;
    onchange?: (m: SyncMode) => void;
  } = $props();

  // Derived from the store, not isAuthenticated(): get(_user) creates no
  // reactive subscription, so the gate never unlocked after a silent refresh.
  let authed = $derived($authStore !== null);
  let canSend = $derived(authed && (deferredVisit || online));
  let tr = $derived.by(() => { $langStore; return t().recorder; });
  let isFr = $derived($langStore === 'fr');

  function select(m: SyncMode) {
    onchange?.(m);
  }
</script>

<div class="sync-toggle" class:deferred={deferredVisit}>
  <!-- Local -->
  <button
    type="button"
    class="sync-option"
    class:active={mode === 'local'}
    onclick={() => select('local')}
  >
    <span class="sync-icon">📱</span>
    <div class="sync-label">
      <span class="sync-name">{isFr ? 'Local seulement' : 'Local only'}</span>
      <span class="sync-desc">{deferredVisit && authed ? tr.visitManualSend : isFr ? 'Hors-ligne, sync après' : 'Offline, sync later'}</span>
    </div>
  </button>

  <!-- Live streaming or automatic upload once the visit ends -->
  <button
    type="button"
    class="sync-option"
    class:active={mode === 'stream'}
    class:disabled={!canSend}
    onclick={() => {
      if (!authed) { goto('/auth?next=' + window.location.pathname); return; }
      if (canSend) select('stream');
    }}
  >
    <span class="sync-icon ev-diamond" class:pulse={!deferredVisit && mode === 'stream'}>◈</span>
    <div class="sync-label">
      <span class="sync-name">{deferredVisit ? tr.visitDeferred : isFr ? 'Stream EigenVertex' : 'Stream to EigenVertex'}</span>
      <span class="sync-desc">
        {#if !authed}
          <span class="login-hint">{isFr ? 'Connexion requise →' : 'Login required →'}</span>
        {:else if deferredVisit}
          {online ? tr.visitAfterStop : tr.visitWhenOnline}
        {:else if !online}
          {isFr ? 'Pas de réseau' : 'No network'}
        {:else}
          {isFr ? 'Envoi en temps réel' : 'Real-time upload'}
        {/if}
      </span>
    </div>
  </button>
</div>

<style>
  .sync-toggle {
    display: flex;
    gap: 6px;
    padding: 3px;
    background: var(--ev-card);
    border: 1px solid var(--ev-border);
    border-radius: var(--radius-md);
  }

  .sync-option {
    flex: 1;
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 11px 12px;
    border: none;
    border-radius: calc(var(--radius-md) - 2px);
    background: none;
    cursor: pointer;
    text-align: left;
    transition: background 120ms, color 120ms;
    color: rgba(255,255,255,0.45);
    font-family: var(--font-sans);
    -webkit-tap-highlight-color: transparent;
  }
  .sync-option:hover:not(.disabled) { background: rgba(255,255,255,0.05); color: var(--ev-text); }
  .sync-option.active {
    background: var(--ev-surface);
    color: var(--ev-text);
    box-shadow: 0 1px 5px rgba(0,0,0,0.5);
  }
  .sync-option.disabled { opacity: 0.4; cursor: default; }

  .sync-icon {
    font-size: 1.1rem;
    flex-shrink: 0;
  }
  .ev-diamond {
    font-size: 1rem;
    color: var(--ev-text-dim);
    transition: color 120ms;
  }
  .sync-option.active .ev-diamond { color: var(--ev-blue); }
  .ev-diamond.pulse { animation: pulse-dot 1.4s ease-in-out infinite; color: var(--ev-blue); }

  .sync-label {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .sync-name {
    font-size: 0.82rem;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sync-desc {
    font-size: 0.65rem;
    color: var(--ev-text-dim);
    opacity: 0.8;
    white-space: nowrap;
  }
  .deferred .sync-option { min-width: 0; }
  .deferred .sync-name, .deferred .sync-desc { white-space: normal; }
  .login-hint { color: var(--ev-blue); }
</style>
