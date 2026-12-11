<script lang="ts">
  // The Threads of a capture as chips: the first is the main Thread, the others are further
  // Threads the session also concerns. Presentational: the parent owns the list and the calls.
  import { langStore, t } from '$lib/i18n/index';
  import { candidatesFor, type ThreadOption } from '$lib/recorder/threadChoice';

  let {
    threads,
    ids,
    busy = false,
    loading = false,
    error = '',
    hint = '',
    onadd,
    onremove,
    onmakemain,
  }: {
    threads: ThreadOption[];
    ids: string[];
    busy?: boolean;
    loading?: boolean;
    error?: string;
    hint?: string;
    onadd: (id: string) => void;
    onremove: (id: string) => void;
    onmakemain: (id: string) => void;
  } = $props();

  let open = $state(false);
  let query = $state('');

  let tr = $derived.by(() => { $langStore; return t().threads; });
  let chosen = $derived(ids.map((id) => threads.find((thread) => thread.id === id) ?? { id, title: '…', workspace_id: null }));
  let options = $derived(candidatesFor(threads, ids, query));

  function pick(id: string) {
    onadd(id);
    query = '';
    open = false;
  }
</script>

<div class="tc" aria-label={tr.label}>
  <div class="tc-row">
    <span class="tc-label">{tr.label}</span>
    {#each chosen as thread, index (thread.id)}
      <span class="tc-chip" class:main={index === 0}>
        <span class="tc-title">{thread.title}</span>
        {#if index === 0}
          <span class="tc-main">{tr.main}</span>
        {:else}
          <button type="button" class="tc-icon" disabled={busy} title={tr.makeMain(thread.title)}
            aria-label={tr.makeMain(thread.title)} onclick={() => onmakemain(thread.id)}>★</button>
        {/if}
        <button type="button" class="tc-icon" disabled={busy} title={tr.remove(thread.title)}
          aria-label={tr.remove(thread.title)} onclick={() => onremove(thread.id)}>×</button>
      </span>
    {/each}
    <button type="button" class="tc-add" disabled={busy || loading} aria-expanded={open}
      onclick={() => (open = !open)}>+ {ids.length ? tr.add : tr.addFirst}</button>
  </div>

  {#if open}
    <div class="tc-sheet">
      <input class="tc-search" placeholder={tr.search} aria-label={tr.search} bind:value={query} />
      <ul class="tc-list">
        {#each options as thread (thread.id)}
          <li><button type="button" class="tc-option" disabled={busy} onclick={() => pick(thread.id)}>
            {thread.title}{thread.workspace_id ? '' : ' · Private'}
          </button></li>
        {:else}
          <li class="tc-empty">{query ? tr.noMatch : tr.none}</li>
        {/each}
      </ul>
    </div>
  {/if}

  {#if loading}
    <small class="tc-hint">{tr.loading}</small>
  {:else if error}
    <small class="tc-error" role="alert">{error}</small>
  {:else}
    <small class="tc-hint">{ids.length ? hint || tr.hint : tr.auto}</small>
  {/if}
</div>

<style>
  .tc { display: flex; flex-direction: column; gap: 6px; }
  .tc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .tc-label {
    font-size: 0.68rem; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase;
    color: var(--ev-text-dim); margin-right: 2px;
  }
  .tc-chip {
    display: inline-flex; align-items: center; gap: 2px; max-width: 100%;
    min-height: 32px; padding: 0 4px 0 12px; border-radius: 999px;
    border: 1px solid var(--ev-border); color: var(--ev-text); font-size: 0.82rem;
  }
  .tc-chip.main { border-color: rgba(154,209,255,0.55); background: var(--ev-blue-bg); }
  .tc-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 14rem; }
  .tc-main {
    margin-left: 4px; font-size: 0.6rem; font-weight: 700; letter-spacing: 0.1em;
    text-transform: uppercase; color: var(--ev-blue);
  }
  .tc-icon {
    display: grid; place-items: center; width: 30px; height: 30px; border-radius: 999px;
    border: 0; background: transparent; color: var(--ev-text-dim); font-size: 0.95rem; cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .tc-icon:hover:not(:disabled) { color: var(--ev-text); }
  .tc-add {
    min-height: 32px; padding: 0 12px; border-radius: 999px; cursor: pointer;
    border: 1px dashed rgba(154,209,255,0.55); background: transparent;
    color: var(--ev-blue); font-size: 0.82rem; font-weight: 600; font-family: var(--font-sans);
  }
  .tc-add:disabled, .tc-icon:disabled, .tc-option:disabled { opacity: 0.5; cursor: not-allowed; }
  .tc-sheet {
    display: flex; flex-direction: column; gap: 6px; padding: 8px;
    border: 1px solid var(--ev-border); border-radius: var(--radius-lg);
  }
  .tc-search {
    min-height: 36px; padding: 0 10px; border-radius: 10px; border: 1px solid var(--ev-border);
    background: transparent; color: var(--ev-text); font-size: 0.9rem; font-family: var(--font-sans);
  }
  .tc-list { list-style: none; margin: 0; padding: 0; max-height: 14rem; overflow-y: auto; }
  .tc-option {
    width: 100%; min-height: 40px; padding: 0 10px; text-align: left; border: 0; border-radius: 8px;
    background: transparent; color: var(--ev-text); font-size: 0.9rem; cursor: pointer;
    font-family: var(--font-sans);
  }
  .tc-option:hover:not(:disabled) { background: var(--ev-blue-bg); }
  .tc-empty { padding: 8px 10px; color: var(--ev-text-dim); font-size: 0.85rem; }
  .tc-hint { color: var(--ev-text-dim); font-size: 0.75rem; }
  .tc-error { color: var(--ev-danger); font-size: 0.75rem; }
</style>
