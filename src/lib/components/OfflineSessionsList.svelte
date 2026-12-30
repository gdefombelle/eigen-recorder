<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { goto } from '$app/navigation';
  import { langStore, t } from '$lib/i18n/index';
  import { authStore } from '$lib/auth/auth';
  import { recorderStore, isSessionSyncable } from '$lib/recorder/recorderStore';
  import { offlineStorage } from '$lib/recorder/offlineStorage';
  import { SESSION_TYPE_LABELS } from '$lib/recorder/types';
  import type { LocalKnowledgeSession } from '$lib/recorder/types';
  import { formatDuration, formatBytes, formatDate } from '$lib/recorder/utils';
  import ShareAudioButton from './ShareAudioButton.svelte';
  import { hasAudioLoss } from './uploadQueueStatus.logic';
  import SessionPlayer from './SessionPlayer.svelte';
  import { openFinalizedSession, openLiveRoom, shareSessionContent } from '$lib/recorder/liveRoom';
  import PostSessionArtifactsPanel from './PostSessionArtifactsPanel.svelte';

  let {
    localOnly = false,
    compact  = false,
    onchange = undefined,
  }: {
    localOnly?: boolean;
    compact?:  boolean;
    /** Called after every load (initial + post-delete) with fresh storage stats. */
    onchange?: (stats: { sessionCount: number; totalBytes: number }) => void;
  } = $props();

  let sessions: LocalKnowledgeSession[] = $state([]);
  let trRec = $derived.by(() => { $langStore; return t().recorder; });
  let statsBySession: Record<string, { chunkCount: number; totalBytes: number; missingCount: number }> = $state({});
  let loading     = $state(true);
  let selectMode  = $state(false);
  let selected    = $state<Set<string>>(new Set());
  let deleting    = $state(false);
  let artifactsSession: LocalKnowledgeSession | null = $state(null);

  // Track which card has its player expanded
  let expandedPlayer: string | null = $state(null);

  // Track which card has the action menu open
  let openMenu: string | null = $state(null);
  let menuPos = $state<{ top: number; right: number }>({ top: 0, right: 0 });
  // Direct refs to each ⋮ button — avoids event-delegation surprises in Svelte 5
  const menuBtnRefs: Record<string, HTMLButtonElement | null> = {};

  // Grouped sessions: sessions sharing the same knowledge_session_id → played together
  let sessionGroups = $derived((() => {
    const groups = new Map<string, LocalKnowledgeSession[]>();
    for (const s of sessions) {
      const key = s.knowledge_session_id ?? s.local_session_id;
      const arr = groups.get(key) ?? [];
      arr.push(s);
      groups.set(key, arr);
    }
    return groups;
  })());

  function playerSessions(session: LocalKnowledgeSession): LocalKnowledgeSession[] {
    const key = session.knowledge_session_id ?? session.local_session_id;
    return sessionGroups.get(key) ?? [session];
  }

  async function load() {
    loading = true;
    await recorderStore.init();
    sessions = await offlineStorage.getAllSessions();
    const statsMap: typeof statsBySession = {};
    for (const s of sessions) {
      statsMap[s.local_session_id] = await offlineStorage.getSessionStats(s.local_session_id);
    }
    statsBySession = statsMap;
    loading = false;

    // Notify parent with fresh totals so storage display stays in sync
    if (onchange) {
      const totalBytes = Object.values(statsMap).reduce((acc, s) => acc + s.totalBytes, 0);
      onchange({ sessionCount: sessions.length, totalBytes });
    }
  }

  // Opening Sessions asks the server about records still shown as "Local" — one it already ended becomes
  // "Envoyée" (no audio re-sent). The list is shown first, then refreshed if anything changed.
  onMount(async () => {
    await load();
    if (localOnly) return;
    try { if ((await recorderStore.reconcileWithServer()) > 0) await load(); } catch { /* optional */ }
  });

  // ── Action menu ──────────────────────────────────────────────
  function openActionMenu(id: string, e: MouseEvent) {
    e.stopPropagation();
    if (openMenu === id) { openMenu = null; return; }
    // Use the stored ref — getBoundingClientRect() on the exact button element.
    // This avoids Svelte 5 event-delegation ambiguity (e.currentTarget / e.target
    // may point to SVG children, not the button itself).
    const btn = menuBtnRefs[id];
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    menuPos = {
      top:   rect.bottom + 4,
      right: window.innerWidth - rect.right,
    };
    openMenu = id;
  }

  // Action 1 — purge audio blobs only (D-02)
  async function purgeAudio(session: LocalKnowledgeSession, e: MouseEvent) {
    e.stopPropagation();
    openMenu = null;
    const stats = statsBySession[session.local_session_id];
    if (!stats?.totalBytes) return; // nothing to purge
    if (!confirm(
      `Supprimer les fichiers audio de « ${session.title} » ?\n` +
      `Les métadonnées et l'historique de transport sont conservés.\n` +
      `Cette action est irréversible.`
    )) return;
    await offlineStorage.purgeAudio(session.local_session_id);
    await load();
  }

  // Action 2 — delete session entirely (D-02)
  async function del(session: LocalKnowledgeSession, e: MouseEvent) {
    e.stopPropagation();
    openMenu = null;
    if (!confirm(
      `Supprimer définitivement la session « ${session.title} » ?\n` +
      `Toutes les données (audio et métadonnées) seront effacées.\n` +
      `Cette action est irréversible.`
    )) return;
    await offlineStorage.deleteSession(session.local_session_id);
    await load();
  }

  // ── Live Room ─────────────────────────────────────────────────
  let liveRoomLoadingId: string | null = $state(null); // local_session_id currently loading
  let liveRoomErrorId:   string | null = $state(null); // local_session_id with last error

  // ── Share session content ────────────────────────────────────
  let shareLoadingId: string | null = $state(null); // local_session_id currently sharing
  let shareMessageId:  string | null = $state(null); // local_session_id with a message to show
  let shareMessage:    string        = $state('');   // the message itself — success or error
  let shareIsError:    boolean       = $state(false);

  async function handleShareSessionContent(session: LocalKnowledgeSession, e: MouseEvent) {
    e.stopPropagation();
    openMenu = null;
    if (!session.knowledge_session_id) return;
    shareLoadingId = session.local_session_id;
    shareMessageId = null;
    shareMessage   = '';
    shareIsError   = false;
    try {
      const result = await shareSessionContent(session.knowledge_session_id, session.title);
      if (result.kind === 'shared') {
        if (result.method === 'clipboard') {
          shareMessageId = session.local_session_id;
          shareMessage   = 'Link copied!';
          setTimeout(() => { if (shareMessageId === session.local_session_id) shareMessageId = null; }, 2500);
        }
        // native_share: no message needed — the share sheet gives its own feedback
      } else if (result.kind === 'unavailable') {
        shareMessageId = session.local_session_id;
        shareMessage   = 'Session content sharing isn\'t available yet.';
      } else {
        shareMessageId = session.local_session_id;
        shareMessage   = result.message;
        shareIsError   = true;
      }
    } catch (e) {
      shareMessageId = session.local_session_id;
      shareMessage   = e instanceof Error ? e.message : 'Failed to share.';
      shareIsError   = true;
    } finally {
      shareLoadingId = null;
    }
  }

  async function handleOpenLiveRoom(session: LocalKnowledgeSession, e: MouseEvent) {
    e.stopPropagation();
    openMenu = null;
    if (!session.knowledge_session_id) return;
    liveRoomLoadingId = session.local_session_id;
    liveRoomErrorId   = null;
    try {
      if (session.status === 'stopped_local' || session.status === 'synced' || session.status === 'mock_synced') {
        const result = await openFinalizedSession(session.knowledge_session_id);
        if (result.kind === 'live_state') {
          // live-state returned no Studio URL — open workspace (Live Room tab) instead
          artifactsSession = session;
        }
      } else {
        await openLiveRoom(session.knowledge_session_id);
      }
    } catch {
      liveRoomErrorId = session.local_session_id;
    } finally {
      liveRoomLoadingId = null;
    }
  }

  // ── i18n (list-level strings; one language at a time, never mixed) ──
  let isFr   = $derived($langStore === 'fr');
  let authed = $derived($authStore !== null);
  let online = $derived($recorderStore.isOnline);

  const STR = {
    fr: {
      loading: 'Chargement…', emptyTitle: 'Aucune session', emptyHint: 'Lancez une nouvelle session pour commencer à enregistrer.',
      selectAll: 'Tout sélectionner', deselectAll: 'Tout désélectionner', select: 'Sélectionner', cancel: 'Annuler',
      selected: (n: number) => `${n} sélectionnée${n > 1 ? 's' : ''}`,
      del: 'Supprimer', deleting: 'Suppression…',
      delConfirm: (n: number) => `Supprimer ${n} session${n > 1 ? 's' : ''} ?`,
      openContent: 'Ouvrir le contenu', shareContent: 'Partager le contenu', sharing: 'Partage…',
      openLive: 'Ouvrir la Live Room', opening: 'Ouverture…',
      purge: "Purger l'audio", delAll: 'Supprimer entièrement',
      sync: 'Synchroniser', syncN: (n: number) => `Synchroniser ${n}`, syncing: 'Synchronisation…',
      syncProgress: (i: number, n: number) => `Synchronisation ${i}/${n}…`,
      syncSignIn: 'Se connecter pour synchroniser', syncOffline: 'Hors ligne', 
      syncOk: (n: number) => `${n} session${n > 1 ? 's' : ''} synchronisée${n > 1 ? 's' : ''}.`,
      syncPartial: (n: number, partial: number) => `${n} sessions synchronisées, dont ${partial} avec un audio incomplet.`,
      syncFail: (n: number, msg: string) => `${n} échec${n > 1 ? 's' : ''} : ${msg}`,
      st: { draft: 'Brouillon', ready: 'Prête', local: 'Local', paused: 'En pause', synced: 'Envoyée', sending: 'Envoi…', error: 'Erreur' },
      err: 'Erreur',
    },
    en: {
      loading: 'Loading…', emptyTitle: 'No sessions yet', emptyHint: 'Start a new session to begin recording.',
      selectAll: 'Select all', deselectAll: 'Deselect all', select: 'Select', cancel: 'Cancel',
      selected: (n: number) => `${n} selected`,
      del: 'Delete', deleting: 'Deleting…',
      delConfirm: (n: number) => `Delete ${n} session${n > 1 ? 's' : ''}?`,
      openContent: 'Open session content', shareContent: 'Share session content', sharing: 'Sharing…',
      openLive: 'Open Live Room', opening: 'Opening…',
      purge: 'Purge audio', delAll: 'Delete entirely',
      sync: 'Sync', syncN: (n: number) => `Sync ${n}`, syncing: 'Syncing…',
      syncProgress: (i: number, n: number) => `Syncing ${i}/${n}…`,
      syncSignIn: 'Sign in to sync', syncOffline: 'Offline',
      syncOk: (n: number) => `${n} session${n > 1 ? 's' : ''} synced.`,
      syncPartial: (n: number, partial: number) => `${n} sessions sent, including ${partial} with incomplete audio.`,
      syncFail: (n: number, msg: string) => `${n} failed: ${msg}`,
      st: { draft: 'Draft', ready: 'Ready', local: 'Local', paused: 'Paused', synced: 'Synced', sending: 'Sending…', error: 'Error' },
      err: 'Error',
    },
  };
  let S = $derived(isFr ? STR.fr : STR.en);

  // ── Sync to EigenVertex ───────────────────────────────────────
  // The recorder and the archive offer the same manual action, including a live backup.
  function isSyncable(s: LocalKnowledgeSession): boolean {
    const stats = statsBySession[s.local_session_id];
    return isSessionSyncable(s, stats?.chunkCount ?? 0, stats?.missingCount ?? 0);
  }

  let syncingIds  = $state<Set<string>>(new Set());
  let syncStatus  = $state('');          // progress / result banner text
  let syncIsError = $state(false);
  let syncBusy    = $derived(syncingIds.size > 0);

  async function syncOne(id: string): Promise<string | null> {
    const synced = await recorderStore.mockUpload(id);
    const st = get(recorderStore);
    if (st.state === 'error') {
      const msg = st.errorMessage ?? S.err;
      recorderStore.clearError();
      return msg;
    }
    return synced ? null : S.err;
  }

  async function syncMany(targets: LocalKnowledgeSession[]) {
    if (targets.length === 0 || syncBusy) return;
    if (!authed) { goto('/auth?next=/recorder/offline'); return; }
    syncIsError = false;
    const sent = new Set<string>();
    let fail = 0, lastErr = '', queued = false;
    for (let i = 0; i < targets.length; i++) {
      const id = targets[i].local_session_id;
      syncStatus  = S.syncProgress(i + 1, targets.length);
      syncingIds  = new Set([id]);
      const err = await syncOne(id);
      if (err && !online) {
        const saved = await offlineStorage.getSession(id);
        if (saved?.metadata.backend_stop_pending && !saved.metadata.send_on_gesture
          && !saved.metadata.replacement_required && !hasAudioLoss(saved.metadata)) {
          queued = true;
          continue;
        }
      }
      if (err) { fail++; lastErr = err; } else { sent.add(id); }
    }
    syncingIds = new Set();
    if (selectMode) exitSelectMode();
    await load();
    // A native retry may have recovered the missing file. Report the persisted result.
    const partial = sessions.filter(s => sent.has(s.local_session_id) && hasAudioLoss(s.metadata)).length;
    const messages: string[] = [];
    if (fail) messages.push(S.syncFail(fail, lastErr));
    if (partial) messages.push(sent.size === 1 ? trRec.sentIncomplete : S.syncPartial(sent.size, partial));
    else if (!fail && sent.size) messages.push(S.syncOk(sent.size));
    if (queued) messages.push(trRec.audioPending);
    syncIsError = fail > 0;
    syncStatus = messages.join(' ');
  }

  function syncFromMenu(session: LocalKnowledgeSession, e: MouseEvent) {
    e.stopPropagation();
    openMenu = null;
    syncMany([session]);
  }

  let selectedSyncable = $derived(sessions.filter((s) => selected.has(s.local_session_id) && isSyncable(s)));

  // ── Selection mode helpers ────────────────────────────────────
  function enterSelectMode() {
    selectMode = true;
    selected   = new Set();
  }

  function exitSelectMode() {
    selectMode = false;
    selected   = new Set();
  }

  function toggleSelect(id: string) {
    const next = new Set(selected);
    next.has(id) ? next.delete(id) : next.add(id);
    selected = next;
  }

  function toggleAll() {
    if (selected.size === sessions.length) {
      selected = new Set();
    } else {
      selected = new Set(sessions.map((s) => s.local_session_id));
    }
  }

  async function deleteSelected() {
    if (selected.size === 0) return;
    if (!confirm(S.delConfirm(selected.size))) return;
    deleting = true;
    await Promise.all([...selected].map((id) => offlineStorage.deleteSession(id)));
    deleting = false;
    exitSelectMode();
    await load();
  }

  function statusBadge(session: LocalKnowledgeSession): { cls: string; label: string } {
    const status = session.metadata.replacement_required ? 'stopped_local' : session.status;
    if ((status === 'synced' || status === 'mock_synced') && hasAudioLoss(session.metadata)) {
      return { cls: 'badge-orange', label: trRec.sentIncomplete };
    }
    // 'recording_offline' persists on sessions whose recording ended without the
    // final status write; for the user the audio is simply saved locally → "Local".
    const map: Record<string, { cls: string; label: string }> = {
      draft:             { cls: 'badge-gray',   label: S.st.draft },
      ready:             { cls: 'badge-gray',   label: S.st.ready },
      recording_offline: { cls: 'badge-orange', label: S.st.local },
      paused:            { cls: 'badge-orange', label: S.st.paused },
      stopped_local:     { cls: 'badge-orange', label: S.st.local },
      synced:            { cls: 'badge-green',  label: '◈ ' + S.st.synced },
      mock_uploading:    { cls: 'badge-blue',   label: S.st.sending },
      mock_synced:       { cls: 'badge-green',  label: '◈ ' + S.st.synced },
      error:             { cls: 'badge-red',    label: S.st.error },
    };
    return map[status] ?? { cls: 'badge-gray', label: status };
  }
</script>

<div class="sessions-list">
  {#if artifactsSession?.knowledge_session_id}
    <PostSessionArtifactsPanel
      sessionId={artifactsSession.knowledge_session_id}
      title={artifactsSession.title}
      onclose={() => { artifactsSession = null; }}
    />
  {/if}
  {#if loading}
    <div class="loading">
      <span class="spinner-sm"></span> {S.loading}
    </div>

  {:else if sessions.length === 0}
    <div class="empty-state">
      <div class="empty-state-icon">🎙</div>
      <h3>{S.emptyTitle}</h3>
      <p>{S.emptyHint}</p>
    </div>

  {:else}
    <!-- ── List header: Select toggle ── -->
    {#if !compact}
      <div class="list-header">
        {#if selectMode}
          <button class="header-btn" onclick={toggleAll}>
            {selected.size === sessions.length ? S.deselectAll : S.selectAll}
          </button>
          <span class="select-count">{S.selected(selected.size)}</span>
          <button class="header-btn cancel-btn" onclick={exitSelectMode}>{S.cancel}</button>
        {:else}
          <button class="header-btn" onclick={enterSelectMode}>{S.select}</button>
        {/if}
      </div>
    {/if}

    {#if syncStatus}
      <div class="sync-banner" class:sync-banner-error={syncIsError} role="status">
        {#if syncBusy}<span class="spinner-sm"></span>{/if}
        <span>{syncStatus}</span>
        {#if !syncBusy}
          <button class="sync-banner-close" aria-label="OK" onclick={() => { syncStatus = ''; }}>×</button>
        {/if}
      </div>
    {/if}

    <div class="list">
      {#each sessions as session (session.local_session_id)}
        {@const stats = statsBySession[session.local_session_id] ?? { chunkCount: 0, totalBytes: 0, missingCount: 0 }}
        {@const badge = statusBadge(session)}
        {@const audioLoss = hasAudioLoss(session.metadata)}
        {@const isSelected = selected.has(session.local_session_id)}

        <div
          class="session-card"
          class:is-selected={isSelected}
          role="button"
          tabindex="0"
          onclick={() => {
            if (selectMode) {
              toggleSelect(session.local_session_id);
            } else {
              goto(`/recorder/session/${session.local_session_id}`);
            }
          }}
          onkeydown={(e) => {
            if (e.key === 'Enter') {
              selectMode ? toggleSelect(session.local_session_id) : goto(`/recorder/session/${session.local_session_id}`);
            }
          }}
        >
          <!-- Top row: checkbox (select mode) or type + status badges -->
          <div class="card-top">
            {#if selectMode && !compact}
              <span class="check-box" class:checked={isSelected}>
                {#if isSelected}
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="1.5 6 4.5 9 10.5 3"/>
                  </svg>
                {/if}
              </span>
            {/if}
            <span class="type-label">{SESSION_TYPE_LABELS[session.session_type] ?? session.session_type}</span>
            <div class="badges">
              <span class="badge {badge.cls}">{badge.label}</span>
            </div>
          </div>

          <!-- Title -->
          <div class="card-title">{session.title}</div>
          {#if audioLoss}
            {#if session.status !== 'synced' && session.status !== 'mock_synced'}
              <small>{session.metadata.audio_write_failed ? trRec.audioWriteFailed : trRec.audioMissing}</small>
            {/if}
          {:else if session.metadata.replacement_reason}
            <small>{trRec.replacementReason(session.metadata.replacement_reason)}</small>
          {:else if stats.missingCount && session.metadata.backend_stop_pending}
            <small>{trRec.audioPending}</small>
          {/if}

          <!-- Session content CTA — visible for synced/stopped sessions with EigenVertex content -->
          {#if !selectMode && session.knowledge_session_id && (session.status === 'synced' || session.status === 'stopped_local' || session.status === 'mock_synced')}
            <div class="content-cta-row" role="none" onclick={(e) => e.stopPropagation()}>
              <button
                class="content-cta-btn"
                onclick={(e) => { e.stopPropagation(); artifactsSession = session; }}
              >
                <svg width="12" height="12" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 1.8h6l3 3V13H3z"/><path d="M9 1.8v3h3M5 8h5M5 10.5h5"/>
                </svg>
                Open session content
              </button>
            </div>
          {/if}

          <!-- Meta row: date · duration · chunks · size · location -->
          <div class="card-meta">
            <span>{formatDate(session.created_at)}</span>
            {#if session.duration_ms > 0}
              <span class="sep">·</span>
              <span>{formatDuration(session.duration_ms)}</span>
            {/if}
            {#if stats.chunkCount > 0}
              <span class="sep">·</span>
              <span>{stats.chunkCount} chunk{stats.chunkCount > 1 ? 's' : ''}</span>
              <span class="sep">·</span>
              <span>{formatBytes(stats.totalBytes)}</span>
            {/if}
            {#if session.location_label}
              <span class="sep">·</span>
              <span class="meta-location">
                <svg width="9" height="9" viewBox="0 0 10 13" fill="currentColor" style="opacity:0.6;flex-shrink:0">
                  <path d="M5 0C2.24 0 0 2.24 0 5c0 3.75 5 8 5 8s5-4.25 5-8c0-2.76-2.24-5-5-5zm0 6.5A1.5 1.5 0 1 1 5 3.5a1.5 1.5 0 0 1 0 3z"/>
                </svg>
                {session.location_label}
              </span>
            {/if}
          </div>

          <!-- Actions (hidden in select mode) -->
          {#if !compact && !selectMode}
            <div class="card-actions" role="none" onclick={(e) => e.stopPropagation()}>
              <!-- Play button (only when audio is available locally) -->
              {#if stats.chunkCount > 0}
                <button
                  class="action-btn play-inline-btn"
                  class:active={expandedPlayer === session.local_session_id}
                  onclick={(e) => { e.stopPropagation(); expandedPlayer = expandedPlayer === session.local_session_id ? null : session.local_session_id; }}
                  title={expandedPlayer === session.local_session_id ? 'Fermer le lecteur' : 'Écouter'}
                  aria-label="Écouter"
                >
                  {#if expandedPlayer === session.local_session_id}
                    <!-- close icon -->
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                      <line x1="2" y1="2" x2="12" y2="12"/><line x1="12" y1="2" x2="2" y2="12"/>
                    </svg>
                  {:else}
                    <!-- play icon -->
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor">
                      <polygon points="3 2 12 7 3 12"/>
                    </svg>
                  {/if}
                </button>
                <ShareAudioButton
                  sessionId={session.local_session_id}
                  chunkCount={stats.chunkCount}
                  variant="icon"
                />
              {/if}

              <!-- ⋮ overflow menu: purge audio / delete entirely -->
              <div class="menu-wrap" role="none">
                <button
                  class="action-btn menu-trigger"
                  bind:this={menuBtnRefs[session.local_session_id]}
                  onclick={(e) => openActionMenu(session.local_session_id, e)}
                  aria-label="Actions"
                  title="Actions"
                >
                  <svg width="4" height="14" viewBox="0 0 4 16" fill="currentColor">
                    <circle cx="2" cy="2"  r="1.5"/>
                    <circle cx="2" cy="8"  r="1.5"/>
                    <circle cx="2" cy="14" r="1.5"/>
                  </svg>
                </button>

                {#if openMenu === session.local_session_id}
                  <!-- svelte-ignore a11y_no_static_element_interactions -->
                  <div class="action-menu animate-fade-in" role="menu"
                    style="top:{menuPos.top}px;right:{menuPos.right}px"
                    onclick={(e) => e.stopPropagation()}>
                    {#if isSyncable(session)}
                      <button
                        class="menu-item menu-item-live-room"
                        role="menuitem"
                        disabled={syncBusy || (authed && !online && (audioLoss || session.metadata.replacement_required))}
                        onclick={(e) => syncFromMenu(session, e)}
                      >
                        <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M7.5 11.5V3M4 6.5l3.5-3.5L11 6.5M2.5 12.5h10"/>
                        </svg>
                        {#if !authed}
                          {S.syncSignIn}
                        {:else if audioLoss}
                          {trRec.sendRemaining}
                        {:else}
                          {session.metadata.replacement_required ? trRec.sendAudio : S.sync}
                        {/if}
                        {#if authed && !online}<span class="menu-hint">{S.syncOffline}</span>{/if}
                      </button>
                    {/if}
                    {#if session.knowledge_session_id}
                      <button
                        class="menu-item"
                        role="menuitem"
                        onclick={(e) => {
                          e.stopPropagation();
                          openMenu = null;
                          artifactsSession = session;
                        }}
                      >
                        <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                          <path d="M3 1.8h6l3 3V13H3z"/><path d="M9 1.8v3h3M5 8h5M5 10.5h5"/>
                        </svg>
                        {S.openContent}
                      </button>
                      <button
                        class="menu-item"
                        role="menuitem"
                        disabled={shareLoadingId === session.local_session_id}
                        onclick={(e) => handleShareSessionContent(session, e)}
                      >
                        <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                          <circle cx="11.5" cy="3.5" r="1.7"/><circle cx="3.5" cy="7.5" r="1.7"/><circle cx="11.5" cy="11.5" r="1.7"/>
                          <path d="M5.1 6.6 9.9 4.4M5.1 8.4l4.8 2.2"/>
                        </svg>
                        {#if shareLoadingId === session.local_session_id}<span class="spinner-sm"></span>{S.sharing}{:else}{S.shareContent}{/if}
                        {#if shareMessageId === session.local_session_id}
                          <span class="menu-hint" class:menu-hint-error={shareIsError}>{shareMessage}</span>
                        {/if}
                      </button>
                      <button
                        class="menu-item menu-item-live-room"
                        role="menuitem"
                        disabled={liveRoomLoadingId === session.local_session_id}
                        onclick={(e) => handleOpenLiveRoom(session, e)}
                      >
                        <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                          <rect x="1" y="3" width="13" height="9" rx="1.5"/>
                          <path d="M5 7h5M7.5 5v4"/>
                        </svg>
                        {#if liveRoomLoadingId === session.local_session_id}<span class="spinner-sm"></span>{S.opening}{:else}{S.openLive}{/if}
                        {#if liveRoomErrorId === session.local_session_id}
                          <span class="menu-hint menu-hint-error">{S.err}</span>
                        {/if}
                      </button>
                    {/if}
                    {#if stats.totalBytes > 0}
                      <button
                        class="menu-item"
                        role="menuitem"
                        onclick={(e) => purgeAudio(session, e)}
                      >
                        <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                          <path d="M2 4h11M6 4V2h3v2M5 4l.5 9M10 4l-.5 9M7.5 4v9"/>
                        </svg>
                        {S.purge}
                        <span class="menu-hint">{formatBytes(stats.totalBytes)}</span>
                      </button>
                    {/if}
                    <button
                      class="menu-item menu-item-danger"
                      role="menuitem"
                      onclick={(e) => del(session, e)}
                    >
                      <svg width="13" height="13" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                        <path d="M2 4h11M6 4V2h3v2M5 4l.5 9M10 4l-.5 9M7.5 4v9"/>
                      </svg>
                      {S.delAll}
                    </button>
                  </div>
                {/if}
              </div>
            </div>
          {/if}
        </div>

        <!-- Inline player (shown when expanded) -->
        {#if !compact && expandedPlayer === session.local_session_id}
          <div class="player-wrap" role="none" onclick={(e) => e.stopPropagation()}>
            <SessionPlayer sessions={playerSessions(session)} />
          </div>
        {/if}
      {/each}
    </div>

    <!-- ── Bottom action bar (select mode only) ── -->
    {#if selectMode && !compact}
      <div class="select-bar">
        {#if selectedSyncable.length > 0}
          <button
            class="sync-selected-btn"
            onclick={() => syncMany(selectedSyncable)}
            disabled={syncBusy || deleting || (authed && !online && selectedSyncable.some(s => hasAudioLoss(s.metadata) || s.metadata.replacement_required))}
          >
            {#if syncBusy}
              <span class="spinner-sm"></span> {S.syncing}
            {:else}
              <svg width="14" height="14" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M7.5 11.5V3M4 6.5l3.5-3.5L11 6.5M2.5 12.5h10"/>
              </svg>
              {#if !authed}
                {S.syncSignIn}
              {:else if selectedSyncable.some(s => hasAudioLoss(s.metadata))}
                {trRec.sendRemaining}{#if selectedSyncable.length > 1} ({selectedSyncable.length}){/if}
              {:else}
                {S.syncN(selectedSyncable.length)}
              {/if}
            {/if}
          </button>
        {/if}
        <button
          class="delete-selected-btn"
          onclick={deleteSelected}
          disabled={selected.size === 0 || deleting || syncBusy}
        >
          {#if deleting}
            <span class="spinner-sm"></span> {S.deleting}
          {:else}
            <svg width="14" height="14" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
              <path d="M2 4h11M6 4V2h3v2M5 4l.5 9M10 4l-.5 9M7.5 4v9"/>
            </svg>
            {S.del}{selected.size > 0 ? ` ${selected.size}` : ''}
          {/if}
        </button>
      </div>
    {/if}
  {/if}
</div>

<style>
  .sessions-list { display: flex; flex-direction: column; }

  .loading {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    color: var(--ev-text-dim);
    font-size: 0.875rem;
    padding: var(--sp-8) 0;
    justify-content: center;
  }

  .list { display: flex; flex-direction: column; gap: var(--sp-2); }

  /* ── Card ── */
  .session-card {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    background: var(--ev-card);
    border: 1px solid var(--ev-border);
    border-radius: var(--radius-lg);
    cursor: pointer;
    transition: border-color 120ms, background 120ms;
    -webkit-tap-highlight-color: transparent;
  }
  .session-card:hover  { border-color: rgba(154,209,255,0.25); background: var(--ev-surface); }
  .session-card:active { opacity: 0.85; }

  /* ── Top row ── */
  .card-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
  }

  .type-label {
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--ev-text-dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
    min-width: 0;
  }

  .badges {
    display: flex;
    gap: 4px;
    flex-shrink: 0;
  }

  /* ── Title ── */
  .card-title {
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--ev-text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    line-height: 1.3;
  }

  /* ── Meta ── */
  .card-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    font-size: 0.72rem;
    color: var(--ev-text-dim);
    line-height: 1;
  }
  .sep { color: rgba(255,255,255,0.2); }

  .meta-location {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* ── Open session content CTA ── */
  .content-cta-row {
    display: flex;
  }
  .content-cta-btn {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 7px 13px; border-radius: 20px; font-size: .75rem; font-weight: 600;
    border: 1px solid rgba(87,184,222,.4); background: rgba(21,62,74,.45); color: #b6e4ff;
    cursor: pointer; transition: background 120ms, border-color 120ms;
    -webkit-tap-highlight-color: transparent;
  }
  .content-cta-btn:hover { background: rgba(21,62,74,.7); border-color: rgba(87,184,222,.65); }
  .content-cta-btn:active { opacity: .8; }

  /* ── Actions ── */
  .card-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-top: 4px;
    padding-top: 8px;
    border-top: 1px solid var(--ev-border);
  }

  /* ── Action buttons (play inline, share, menu trigger) ── */
  .action-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--ev-text-dim);
    cursor: pointer;
    transition: all 120ms;
    flex-shrink: 0;
    padding: 0;
    -webkit-tap-highlight-color: transparent;
  }
  .action-btn:hover { border-color: rgba(255,255,255,0.12); color: var(--ev-text); background: rgba(255,255,255,0.04); }
  .action-btn.active { color: var(--ev-blue); border-color: rgba(154,209,255,0.3); background: var(--ev-blue-bg); }

  .play-inline-btn { color: var(--ev-blue); }
  .play-inline-btn:hover { border-color: rgba(154,209,255,0.35); background: var(--ev-blue-bg); }

  .menu-trigger { /* margin-left: auto handled by .menu-wrap */ }

  /* ── Overflow action menu ── */
  .menu-wrap {
    position: relative;
    flex-shrink: 0;
    margin-left: auto; /* push ⋮ to right edge of card-actions flex container */
  }
  .action-menu {
    position: fixed;
    /* top/right set via inline style from getBoundingClientRect() —
       escapes the overflow-x:hidden on <main> that clips abs children */
    background: var(--ev-surface, #1a1a2e);
    border: 1px solid var(--ev-border);
    border-radius: var(--radius-md);
    overflow: hidden;
    z-index: 500;
    min-width: 180px;
    box-shadow: 0 8px 24px rgba(0,0,0,0.55);
  }
  .menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border: none;
    border-bottom: 1px solid var(--ev-border);
    background: none;
    color: var(--ev-text);
    font-size: 0.82rem;
    font-family: var(--font-sans);
    cursor: pointer;
    text-align: left;
    width: 100%;
    transition: background 80ms;
    -webkit-tap-highlight-color: transparent;
  }
  .menu-item:last-child { border-bottom: none; }
  .menu-item:hover { background: rgba(255,255,255,0.05); }
  .menu-item-danger { color: var(--ev-danger, #e5484d); }
  .menu-item-danger:hover { background: rgba(229,72,77,0.08); }
  .menu-item-live-room { color: var(--ev-blue); }
  .menu-item-live-room:hover { background: rgba(154,209,255,0.07); }
  .menu-item-live-room:disabled { opacity: 0.55; cursor: not-allowed; }
  .menu-hint { margin-left: auto; font-size: 0.7rem; color: var(--ev-text-dim); }
  .menu-hint-error { color: var(--ev-danger, #e5484d); }

  /* ── Inline player ── */
  .player-wrap {
    margin-top: var(--sp-2);
    padding: 0 2px;
  }

  @keyframes animate-fade-in {
    from { opacity: 0; transform: translateY(4px); }
    to   { opacity: 1; transform: translateY(0); }
  }
  .animate-fade-in { animation: animate-fade-in 120ms ease-out; }

  /* ── List header ── */
  .list-header {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding-bottom: var(--sp-2);
    margin-bottom: var(--sp-1);
  }

  .header-btn {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--ev-blue);
    background: none;
    border: none;
    padding: 4px 2px;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .header-btn:active { opacity: 0.65; }
  .cancel-btn { color: var(--ev-text-dim); margin-left: auto; }

  .select-count {
    flex: 1;
    text-align: center;
    font-size: 0.78rem;
    color: var(--ev-text-dim);
  }

  /* ── Checkbox ── */
  .check-box {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: 1.5px solid var(--ev-border);
    background: transparent;
    flex-shrink: 0;
    transition: border-color 100ms, background 100ms;
    color: #fff;
  }
  .check-box.checked {
    border-color: var(--ev-blue);
    background: var(--ev-blue);
  }

  /* ── Selected card highlight ── */
  .session-card.is-selected {
    border-color: var(--ev-blue);
    background: rgba(154,209,255,0.07);
  }

  /* ── Bottom delete bar ── */
  .select-bar {
    display: flex;
    gap: var(--sp-2);
    position: sticky;
    bottom: 0;
    padding: var(--sp-3) 0 var(--sp-2);
    background: linear-gradient(to bottom, transparent, var(--ev-bg) 40%);
  }

  .delete-selected-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    flex: 1;
    min-width: 0;
    padding: 13px;
    border: none;
    border-radius: var(--radius-lg);
    background: var(--ev-danger);
    color: #fff;
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 120ms;
  }
  .sync-selected-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    flex: 1;
    min-width: 0;
    padding: 13px;
    border: 1px solid var(--ev-blue);
    border-radius: var(--radius-lg);
    background: rgba(154,209,255,0.14);
    color: var(--ev-blue);
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 120ms;
  }
  .sync-selected-btn:disabled { opacity: 0.45; cursor: default; }
  .sync-selected-btn:not(:disabled):active { opacity: 0.8; }

  .sync-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: var(--sp-3);
    padding: 10px 12px;
    border: 1px solid var(--ev-border);
    border-radius: var(--radius-lg);
    font-size: 0.82rem;
    color: var(--ev-blue);
    background: rgba(154,209,255,0.07);
  }
  .sync-banner-error { color: var(--ev-danger); background: rgba(239,68,68,0.08); }
  .sync-banner-close {
    margin-left: auto;
    background: none;
    border: none;
    color: inherit;
    font-size: 1.1rem;
    line-height: 1;
    cursor: pointer;
  }

  .delete-selected-btn:disabled { opacity: 0.45; cursor: default; }
  .delete-selected-btn:not(:disabled):active { opacity: 0.8; }

  .spinner-sm {
    display: inline-block;
    width: 14px;
    height: 14px;
    border: 2px solid var(--ev-border);
    border-top-color: var(--ev-blue);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
</style>
