<!-- RecorderMiniK7 — the main recorder screen, inspired by a field dictaphone. -->
<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { goto } from '$app/navigation';
  import { acquireWakeLock, releaseWakeLock, reacquireIfNeeded } from '$lib/utils/wakeLock';
  import { recorderStore, isSessionSyncable } from '$lib/recorder/recorderStore';
  import RecordingTimer from './RecordingTimer.svelte';
  import MicLevelMeter from './MicLevelMeter.svelte';
  import RecorderControls from './RecorderControls.svelte';
  import UploadQueueStatus from './UploadQueueStatus.svelte';
  import OfflineBanner from './OfflineBanner.svelte';
  import { needsUpload, SESSION_TYPE_LABELS } from '$lib/recorder/types';
  import { isSafariLimited, getSupportedMimeType } from '$lib/recorder/audioRecorder';
  import ShareAudioButton from './ShareAudioButton.svelte';
  import { authStore, isAuthenticated } from '$lib/auth/auth';
  import { t, langStore } from '$lib/i18n/index';
  import SyncModeToggle from './SyncModeToggle.svelte';
  import VoiceProcessingToggle from './VoiceProcessingToggle.svelte';
  import { isNative } from '$lib/platform';
  import StreamingIndicator from './StreamingIndicator.svelte';
  import { openLiveRoom, shareLiveRoom } from '$lib/recorder/liveRoom';
  import { keychainErrorStore } from '$lib/auth/pkceFlow';
  import PostSessionArtifactsPanel from './PostSessionArtifactsPanel.svelte';
  import AttachmentStrip from './AttachmentStrip.svelte';
  import AddAttachmentSheet from './AddAttachmentSheet.svelte';
  import AttachmentListPanel from './AttachmentListPanel.svelte';
  import { attachmentQueue } from '$lib/recorder/attachments/attachmentQueue';
  import { attachmentsFor } from '$lib/recorder/attachments/attachmentStore';
  import { addCaptured, type CapturedFile, type CaptureError } from '$lib/recorder/attachments/attachmentCapture';
  import { takePhoto, choosePhotos, chooseDocuments, PickerPermissionError, type PickSource } from '$lib/recorder/attachments/attachmentPicker';
  import { formatOffset, summarize, type AttachmentView } from '$lib/recorder/attachments/attachmentView';
  import { captureScan } from '$lib/recorder/attachments/attachmentScan';
  import { getScanEngine } from '$lib/recorder/scan/scanEngine';
  import { streamGapSuspected } from '$lib/recorder/scan/audioHealth';
  import WebScanner from './WebScanner.svelte';
  import { get } from 'svelte/store';
  import AttachmentSyncBanner from './AttachmentSyncBanner.svelte';

  let { localSessionId }: { localSessionId: string } = $props();

  let store = $derived($recorderStore);
  let session = $derived(store.currentSession);
  let isRecording = $derived(store.state === 'recording_offline');
  let isPaused    = $derived(store.state === 'paused');
  let isStopped   = $derived(store.state === 'stopped_local' || store.state === 'synced' || store.state === 'mock_synced');
  let isStopping  = $derived(store.state === 'stopping');
  let isUploading = $derived(store.state === 'mock_uploading');
  let isFr        = $derived($langStore === 'fr');
  let hasError    = $derived(store.state === 'error');

  let safariLimited = $derived(isSafariLimited());
  let mimeSupported = $derived(getSupportedMimeType());
  // Derived from the store, not isAuthenticated(): get(_user) creates no
  // reactive subscription, so the gate never unlocked after a silent refresh.
  let authed    = $derived($authStore !== null);
  let deferredVisit = $derived(session?.metadata.deferred_visit === true);
  let streamMode = $derived(!deferredVisit && store.syncMode === 'stream');
  let hasFileAudio = $derived(store.chunks.some(c => c.status !== 'backup_only'));
  let isStreaming = $derived(isRecording && streamMode && store.liveStreamState !== 'idle');
  let missingCount = $derived(store.chunks.filter(needsUpload).length);
  let canSend = $derived(session && isSessionSyncable(session, store.chunks.length, missingCount));
  let liveState = $derived(store.liveStreamState);

  let loadError = $state('');

  // ── Attachments (photos / documents placed on the record timeline) ─────────
  let tr = $derived.by(() => { $langStore; return t().attachments; });
  let attachmentItems = $state<AttachmentView[]>([]);
  let attachSheetOpen = $state(false);
  let attachListOpen  = $state(false);
  let attachOffsetMs  = $state(0);
  let attachNotice    = $state('');
  // The scanner exists only in the iOS app (null in the PWA, where the entry is hidden). One scan at a time.
  const scanEngine = getScanEngine();
  let scanning = $state(false);
  let attachNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  let attachSummary = $derived(summarize(attachmentItems));

  // The server never confirmed the end of the record (45 s deadline, error or offline): the audio is safe on the
  // device, the stop is being retried automatically. Independent of attachments.
  let trRec = $derived.by(() => { $langStore; return t().recorder; });
  let stopIssue = $derived(session?.metadata?.backend_stop_pending === true
    ? (session.metadata.backend_stop_issue as { kind: string; message: string; attempts: number } | undefined) ?? null
    : null);
  let stopPending = $derived(session?.metadata?.backend_stop_pending === true);

  $effect(() => attachmentsFor(localSessionId).subscribe((v) => { attachmentItems = v; }));

  function showAttachNotice(msg: string) {
    attachNotice = msg;
    if (attachNoticeTimer) clearTimeout(attachNoticeTimer);
    attachNoticeTimer = setTimeout(() => { attachNotice = ''; }, 7000);
  }

  function captureErrorText(e: CaptureError): string {
    switch (e.reason) {
      case 'too_large':      return tr.errTooLarge(e.filename);
      case 'unsupported':    return tr.errUnsupported(e.filename);
      case 'prepare_failed': return tr.errPrepare(e.filename);
      case 'storage_failed': return tr.errStorage(e.filename);
    }
  }

  // The position is read from the audio clock when the sheet OPENS (the picker can stay up for a minute),
  // and shared by every file picked from it.
  async function openAttachSheet() {
    if (!(isRecording || isPaused)) return;
    attachOffsetMs = await recorderStore.getCaptureOffsetMs();
    attachSheetOpen = true;
  }

  async function handleScan(startOffsetMs: number) {
    if (!scanEngine || scanning) return;
    scanning = true;
    const snap = () => { const s = get(recorderStore); return { state: s.state, syncMode: s.syncMode, framesStreamed: s.framesStreamed }; };
    const before = snap(), startedAt = Date.now();
    try {
      const out = await captureScan(
        { engine: scanEngine, queue: attachmentQueue, getOffsetMs: () => recorderStore.getCaptureOffsetMs() },
        { localSessionId, startOffsetMs, title: tr.defaultScanTitle(formatOffset(startOffsetMs)) },
      );
      if (out.status === 'error') {
        showAttachNotice(out.reason === 'too_large' ? tr.errScanTooLarge(Math.round((out.sizeBytes ?? 0) / 1_000_000)) : out.reason === 'storage_failed' ? tr.errStorage(tr.kindScan) : tr.errScanFailed);
      } else if (out.status === 'added' && out.recompressed) {
        showAttachNotice(tr.scanReduced);
      }
      // Safety net, any scanner: in Stream mode, a long scan during which the live audio frames stopped is reported.
      if (!deferredVisit && out.status !== 'cancelled' && streamGapSuspected(before, snap(), Date.now() - startedAt)) showAttachNotice(tr.scanAudioWarning);
    } finally {
      scanning = false;
    }
  }

  async function handleAttachPick(source: PickSource) {
    const offsetMs = attachOffsetMs;
    attachSheetOpen = false;
    if (source === 'scan') { await handleScan(offsetMs); return; }
    let files: CapturedFile[];
    try {
      files = source === 'camera' ? await takePhoto() : source === 'library' ? await choosePhotos() : await chooseDocuments();
    } catch (e) {
      showAttachNotice(e instanceof PickerPermissionError ? tr.errCameraDenied : tr.errPicker);
      return;
    }
    if (files.length === 0) return;
    const res = await addCaptured(attachmentQueue, {
      localSessionId,
      offsetMs,
      files,
      titleFor: () => tr.defaultPhotoTitle(formatOffset(offsetMs)),
    });
    if (res.errors.length) showAttachNotice(res.errors.map(captureErrorText).join(' '));
  }

  // micLevel needs to update ~3×/s (PCM frames) or 10×/s (native poll).
  // $derived($recorderStore) can batch/skip rapid updates in Svelte 5 —
  // bypass it with an explicit subscription so the meter always reflects reality.
  let micLevelLive = $state(0);
  $effect(() => {
    return recorderStore.subscribe(s => { micLevelLive = s.micLevel; });
  });

  // Keep screen on while recording or paused.
  // Browser releases the lock when the app goes to background; re-acquire on return.
  let shouldKeepAwake = $derived(isRecording || isPaused);
  $effect(() => {
    shouldKeepAwake ? acquireWakeLock() : releaseWakeLock();
  });

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      reacquireIfNeeded(shouldKeepAwake);
    }
  }

  let unsubscribeAttachmentEvents: (() => void) | null = null;

  onMount(async () => {
    recorderStore.init();
    document.addEventListener('visibilitychange', onVisibilityChange);
    // The server cancelled this record's session: unsent attachments were abandoned — tell the user.
    unsubscribeAttachmentEvents = attachmentQueue.subscribe((e) => {
      if (e.type === 'session_cancelled' && e.localSessionId === localSessionId && e.abandoned > 0) {
        showAttachNotice(tr.sessionCancelled(e.abandoned));
      }
    });
    try {
      await recorderStore.loadSession(localSessionId);
    } catch (e) {
      loadError = e instanceof Error ? e.message : 'Failed to load session';
    }
  });

  onDestroy(() => {
    unsubscribeAttachmentEvents?.();
    if (attachNoticeTimer) clearTimeout(attachNoticeTimer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    releaseWakeLock();
  });

  async function handleRec() {
    if (store.state === 'mic_permission_denied') return;
    await recorderStore.startRecording();
  }

  async function handlePause()  { await recorderStore.pauseRecording(); }
  async function handleResume() { await recorderStore.resumeRecording(); }

  async function handleStop() {
    await recorderStore.stopRecording();
  }

  async function handleMockUpload() {
    await recorderStore.mockUpload();
  }

  // ── Live Room ────────────────────────────────────────────────────────────
  // Shown during recording/paused AND after stop. Uses POST /live-share —
  // the share_url returned by the server is the only URL ever opened or shared.
  let liveRoomLoading = $state(false);
  let liveRoomSharing = $state(false);
  let liveRoomError   = $state('');
  let shareConfirm    = $state('');  // brief "Link copied" / "Shared" feedback
  let artifactsPanelOpen = $state(false);

  // Show the Live Room row whenever the session is backed by EigenVertex
  // (i.e. knowledge_session_id is set — true from 'ready' state onwards).
  let canOpenLiveRoom = $derived(
    !!(session?.knowledge_session_id) &&
    (isRecording || isPaused || isStopped || store.state === 'mock_synced' || store.state === 'synced')
  );

  async function handleOpenLiveRoom() {
    const ksId = session?.knowledge_session_id;
    if (!ksId) return;
    liveRoomLoading = true;
    liveRoomError   = '';
    try {
      // Only called while recording is active or paused — opens the live capture view.
      await openLiveRoom(ksId);
    } catch (e) {
      liveRoomError = e instanceof Error ? e.message : 'Failed to open Live Room';
    } finally {
      liveRoomLoading = false;
    }
  }

  async function handleShareLiveRoom() {
    const ksId = session?.knowledge_session_id;
    if (!ksId) return;
    liveRoomSharing = true;
    liveRoomError   = '';
    shareConfirm    = '';
    try {
      const result = await shareLiveRoom(ksId, session?.title ?? 'Session');
      if (result.method === 'clipboard') {
        shareConfirm = 'Link copied!';
        setTimeout(() => { shareConfirm = ''; }, 2500);
      }
      // native_share: no confirmation needed — the share sheet gives its own feedback
    } catch (e) {
      liveRoomError = e instanceof Error ? e.message : 'Failed to share';
    } finally {
      liveRoomSharing = false;
    }
  }
</script>

<div class="k7-shell">

  <!-- ── Finalized session overlay ── -->
  {#if artifactsPanelOpen && session?.knowledge_session_id}
    <PostSessionArtifactsPanel
      sessionId={session.knowledge_session_id}
      title={session.title}
      onclose={() => { artifactsPanelOpen = false; }}
    />
  {/if}

  <!-- ── Attachments: add sheet + full list ── -->
  {#if !isNative()}<WebScanner />{/if}
  {#if attachSheetOpen}
    <AddAttachmentSheet
      scanAvailable={!!scanEngine}
      offsetLabel={formatOffset(attachOffsetMs)}
      onpick={handleAttachPick}
      onclose={() => { attachSheetOpen = false; }}
    />
  {/if}
  {#if attachListOpen}
    <AttachmentListPanel
      items={attachmentItems}
      recording={isRecording}
      paused={isPaused}
      elapsedMs={store.elapsedMs}
      onclose={() => { attachListOpen = false; }}
    />
  {/if}

  <!-- ── Keychain error banner ── -->
  {#if $keychainErrorStore}
    <div class="keychain-error-banner" role="alert">
      ⚠ {$keychainErrorStore}
    </div>
  {/if}

  <!-- ── Offline banner ── -->
  {#if !store.isOnline}
    <OfflineBanner visible />
  {/if}

  <!-- ── Branded nav bar ── -->
  <nav class="page-nav">
    {#if store.state === 'ready' || isStopped}
      <button class="back-btn" onclick={() => goto('/recorder')}>
        <svg width="15" height="15" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M9 3L4 7.5 9 12"/>
        </svg>
        Back
      </button>
    {:else}
      <div class="nav-spacer"></div>
    {/if}

    <div class="brand">
      <svg class="brand-diamond" width="20" height="20" viewBox="0 0 28 28" fill="none">
        <polygon points="14,1.7 26.3,14 14,26.3 1.7,14" stroke="#9ad1ff" stroke-width="1.5"/>
        <polygon points="14,6.2 21.8,14 14,21.8 6.2,14" stroke="#9ad1ff" stroke-width="0.9" opacity=".65"/>
        <line x1="1.7"  y1="14" x2="6.2"  y2="14" stroke="#9ad1ff" stroke-width="0.9" opacity=".55"/>
        <line x1="21.8" y1="14" x2="26.3" y2="14" stroke="#9ad1ff" stroke-width="0.9" opacity=".55"/>
        <line x1="14"   y1="1.7" x2="14"  y2="6.2" stroke="#9ad1ff" stroke-width="0.9" opacity=".55"/>
        <line x1="14"   y1="21.8" x2="14" y2="26.3" stroke="#9ad1ff" stroke-width="0.9" opacity=".55"/>
        <circle cx="14"    cy="12"  r="1" fill="#4ade80"/>
        <circle cx="12.27" cy="15"  r="1" fill="#4ade80"/>
        <circle cx="15.73" cy="15"  r="1" fill="#4ade80"/>
      </svg>
      <span class="brand-name">EIGEN POCKET</span>
    </div>

    <div class="conn-badge" class:online={store.isOnline} class:offline={!store.isOnline}>
      <span class="conn-dot"></span>
      {store.isOnline ? 'Online' : 'Offline'}
    </div>
  </nav>

  <!-- ── Session info bar ── -->
  {#if session}
    <div class="session-info-bar">
      <span class="session-type-tag">{SESSION_TYPE_LABELS[session.session_type]}</span>
      {#if isNative() && store.voiceProcessingEnabled}
        <span class="vp-badge" title="Voice enhancement active — reduces background noise">
          <span aria-hidden="true">✦</span> Enhanced
        </span>
      {/if}
      <span class="session-title-text">{session.title}</span>
    </div>
  {/if}

  <!-- ── Error state ── -->
  {#if loadError}
    <div class="content center-content">
      <div class="error-card card">
        <div class="error-icon">⚠</div>
        <p>{loadError}</p>
        <button class="btn btn-ghost" onclick={() => goto('/recorder')}>Back</button>
      </div>
    </div>

  {:else if hasError}
    <div class="content center-content">
      <div class="error-card card">
        <div class="error-icon">⚠</div>
        <p>{store.errorMessage ?? 'An error occurred.'}</p>
        <div class="flex gap-3">
          <button class="btn btn-ghost" onclick={() => recorderStore.clearError()}>Dismiss</button>
          <button class="btn btn-primary" onclick={() => goto('/recorder')}>Back</button>
        </div>
      </div>
    </div>

  {:else if store.state === 'mic_permission_denied'}
    <div class="content center-content">
      <div class="perm-card card animate-slide-up">
        <div class="perm-icon">🎙</div>
        <h3>Microphone required</h3>
        <p>{store.errorMessage ?? 'Please allow microphone access to start recording.'}</p>
        {#if safariLimited}
          <div class="safari-note">
            <strong>Safari / iOS note:</strong> Go to Settings → Safari → Microphone and allow access.
            For best results, install this app to the Home Screen (Add to Home Screen).
          </div>
        {/if}
        <button class="btn btn-primary" onclick={() => recorderStore.requestMicrophone()}>
          Request Access Again
        </button>
        <button class="btn btn-ghost" onclick={() => goto('/recorder')}>Back</button>
      </div>
    </div>

  {:else if store.state === 'idle' || store.state === 'creating_local_session'}
    <div class="content center-content">
      <div class="loading-state">
        <span class="spinner-lg"></span>
        <span>Loading session…</span>
      </div>
    </div>

  {:else}
    <!-- ── Main recording UI ── -->
    <!-- Scrollable zone : timer + guide + meters + stats -->
    <div class="content k7-content">

      <!-- Timer -->
      <div class="timer-zone">
        <RecordingTimer
          elapsedMs={store.elapsedMs}
          recording={isRecording}
          paused={isPaused}
        />
      </div>

      <!-- System-caused pause (call, Siri, another app, background reclaim) — distinct
           from a user-initiated Pause, so it's never mistaken for an active recording
           silently capturing nothing. -->
      {#if isPaused && store.wasInterrupted}
        <div class="interrupted-banner" role="status">
          <span aria-hidden="true">⚠</span> Interrupted by the system — tap Resume to continue.
        </div>
      {/if}

      <!-- Sync mode toggle — only in ready state, before first REC -->
      {#if store.state === 'ready' && store.chunks.length === 0}
        <SyncModeToggle
          mode={store.syncMode}
          {deferredVisit}
          online={store.isOnline}
          onchange={(m) => recorderStore.setSyncMode(m)}
        />
      {/if}

      <!-- Voice Processing I/O — iOS only, same ready/pre-REC gate as sync mode -->
      {#if store.state === 'ready' && store.chunks.length === 0 && isNative()}
        <VoiceProcessingToggle
          enabled={store.voiceProcessingEnabled}
          onchange={(v) => recorderStore.setVoiceProcessing(v)}
        />
      {/if}

      <!-- Live stream indicator — during recording in stream mode, and post-stop summary -->
      {#if isStreaming || (isStopped && streamMode && !hasFileAudio)}
        <StreamingIndicator
          liveStreamState={liveState}
          framesStreamed={store.framesStreamed}
          pulse={store.streamPulse}
          online={store.isOnline}
        />
      {/if}

      <!-- Mono mic level meter — uses direct subscription, not derived store -->
      <div class="level-zone">
        <MicLevelMeter
          level={micLevelLive}
          active={isRecording}
        />
      </div>

      <!-- ── Live Room — shown during recording/paused/stopped when session is synced ── -->
      {#if canOpenLiveRoom && (isRecording || isPaused)}
        <div class="live-room-row animate-fade-in">
          <button
            class="btn-live-room-inline"
            onclick={handleOpenLiveRoom}
            disabled={liveRoomLoading}
            title="Open Live Room"
          >
            {#if liveRoomLoading}
              <span class="spinner-sm"></span>
            {:else}
              <span class="live-room-icon">◫</span>
            {/if}
            Open Live Room
          </button>
          <button
            class="btn-live-room-share"
            onclick={handleShareLiveRoom}
            disabled={liveRoomSharing}
            title="Share link"
          >
            {#if liveRoomSharing}
              <span class="spinner-sm"></span>
            {:else if shareConfirm}
              ✓
            {:else}
              <svg width="14" height="14" viewBox="0 0 15 15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="2.5" r="1.5"/><circle cx="12" cy="12.5" r="1.5"/><circle cx="3" cy="7.5" r="1.5"/>
                <line x1="10.5" y1="3.4" x2="4.5" y2="6.6"/><line x1="10.5" y1="11.6" x2="4.5" y2="8.4"/>
              </svg>
            {/if}
          </button>
        </div>
        {#if shareConfirm}
          <p class="share-confirm">{shareConfirm}</p>
        {/if}
        {#if liveRoomError && (isRecording || isPaused)}
          <p class="live-room-error">{liveRoomError}</p>
        {/if}
      {/if}

      <!-- ── Attachments strip — photos/documents placed on the timeline while recording ── -->
      {#if attachNotice}
        <p class="attach-notice" role="status">{attachNotice}</p>
      {/if}
      {#if (isRecording || isPaused) && attachmentItems.length > 0}
        <div class="attach-strip-wrap animate-fade-in">
          <AttachmentStrip items={attachmentItems} onseeall={() => { attachListOpen = true; }} />
        </div>
      {/if}


      <!-- Safari warning — only on web, not in Capacitor native app -->
      {#if safariLimited && !mimeSupported && !$authStore}
        <div class="warn-box">
          ⚠ Limited audio support in browser. Install to Home Screen for best results.
        </div>
      {/if}

      <!-- Stats & upload queue — only when there's local audio saved -->
      {#if store.chunks.length > 0}
        <div class="stats-zone card">
          <UploadQueueStatus
            chunks={store.chunks}
            totalSizeBytes={store.totalSizeBytes}
            state={store.state}
            onMockUpload={isStopped ? handleMockUpload : null}
            attachmentCount={attachmentItems.length}
            onattachments={() => { attachListOpen = true; }}
          />
        </div>
      {/if}

      <!-- Post-recording actions (in scroll zone) -->
      {#if isStopped && store.state !== 'mock_synced' && store.state !== 'synced'}
        <div class="post-actions animate-fade-in">
          {#if session?.metadata.audio_write_failed}
            <div class="stop-warning" role="alert">{trRec.audioWriteFailed}</div>
          {:else if session?.metadata.audio_missing}
            <div class="stop-warning" role="alert">{trRec.audioMissing}</div>
          {:else if session?.metadata.replacement_reason}
            <div class="stop-warning" role="alert">{trRec.replacementReason(session.metadata.replacement_reason)}</div>
          {:else if stopPending}
            <div class="stop-warning" role="status">
              <span aria-hidden="true">⚠</span>
              <div>
                <strong>{missingCount ? trRec.audioPending : trRec.finalizeUnconfirmed}</strong>
                {#if stopIssue}<small>{trRec.finalizeIssue(stopIssue.kind, stopIssue.message, stopIssue.attempts)}</small>{/if}
              </div>
            </div>
          {/if}
          <ShareAudioButton sessionId={localSessionId} chunkCount={store.chunks.length} />
          <AttachmentSyncBanner summary={attachSummary} onretry={() => attachmentQueue.retryAll(localSessionId)} />
          {#if session?.knowledge_session_id}
            <button class="btn btn-ghost btn-full" onclick={() => { artifactsPanelOpen = true; }}>
              <span aria-hidden="true">▤</span> Open session content
            </button>
          {/if}

          {#if canSend}
            {#if authed}
              <button class="btn btn-ghost btn-full" onclick={handleMockUpload} disabled={isUploading}>
                {isUploading ? trRec.sendingAudio : trRec.sendAudio}
              </button>
            {:else}
              <button class="signin-sync-btn btn-full" onclick={() => goto(`/auth?next=/recorder/session/${localSessionId}`)}>
                <span class="ev-icon">◈</span>{t().auth.signInToSync}
              </button>
              <p class="signin-sync-hint">{t().auth.signInHint}</p>
            {/if}
          {:else if !hasFileAudio && !session?.metadata.audio_write_failed && streamMode}
            <!-- Was live-streamed via PCM WebSocket -->
            <div class="stream-done" class:stream-failed={liveState === 'failed'}>
              <span class="stream-done-icon">◈</span>
              {#if liveState === 'failed'}
                <span>Stream interrupted — audio may be partial</span>
              {:else}
                <span>{store.framesStreamed} frames streamed to EigenVertex</span>
              {/if}
            </div>
          {/if}

          <button class="btn btn-ghost btn-full" onclick={() => goto('/recorder')}>Back to sessions</button>
        </div>
      {:else if store.state === 'mock_synced' || store.state === 'synced'}
        <div class="post-actions animate-fade-in">
          <ShareAudioButton sessionId={localSessionId} chunkCount={store.chunks.length} />
          <AttachmentSyncBanner summary={attachSummary} onretry={() => attachmentQueue.retryAll(localSessionId)} />
          <div class="synced-msg"><span class="synced-check">✓</span>{isFr ? 'Envoyé à EigenVertex' : 'Synced to EigenVertex'}{#if session?.remote_session_id} — <code>{session.remote_session_id}</code>{/if}</div>
          {#if session?.knowledge_session_id}
            <button class="btn btn-ghost btn-full" onclick={() => { artifactsPanelOpen = true; }}>
              <span aria-hidden="true">▤</span> Open session content
            </button>
          {/if}
          <button class="btn btn-ghost btn-full" onclick={() => goto('/recorder')}>Back to sessions</button>
        </div>
      {:else if isUploading}
        <div class="uploading-state"><span class="spinner-lg"></span><span>Syncing…</span></div>
      {/if}

    </div>

    <!-- ── Controls pinned at bottom — never cut off ── -->
    {#if !isStopped && !isUploading}
      <div class="controls-pinned">
        <RecorderControls
          state={store.state}
          savingStep={store.savingStep}
          onrec={handleRec}
          onpause={handlePause}
          onresume={handleResume}
          onstop={handleStop}
          onattach={openAttachSheet}
        />
      </div>
    {/if}

  {/if}

</div>

<style>
  .stop-warning { display: flex; align-items: flex-start; gap: 10px; width: 100%; padding: 12px var(--sp-3); border-radius: 12px; background: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.4); color: var(--ev-orange); }
  .stop-warning div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .stop-warning strong { font-size: 0.95rem; font-weight: 700; line-height: 1.3; }
  .stop-warning small { font-size: 0.78rem; font-family: var(--font-mono); color: var(--ev-text-dim); word-break: break-word; }
  .attach-strip-wrap { width: 100%; padding: 0 var(--sp-4); }
  .attach-notice {
    margin: 0 var(--sp-4); padding: 10px var(--sp-3); border-radius: 10px;
    background: rgba(245,158,11,0.08); border: 1px solid rgba(245,158,11,0.35);
    color: var(--ev-orange); font-size: 0.88rem; line-height: 1.4;
  }

  .k7-shell {
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--bg);
  }

  /* ── Branded nav bar ── */
  .page-nav {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px var(--sp-4);
    border-bottom: 1px solid var(--ev-border);
    flex-shrink: 0;
    min-height: 54px;
  }

  .back-btn {
    display: flex;
    align-items: center;
    gap: 4px;
    background: none;
    border: none;
    color: var(--ev-blue);
    font-size: 0.82rem;
    font-weight: 600;
    font-family: var(--font-sans);
    cursor: pointer;
    padding: 4px 0;
    flex-shrink: 0;
    transition: opacity 120ms;
  }
  .back-btn:hover { opacity: 0.7; }
  .nav-spacer { width: 60px; flex-shrink: 0; }

  .brand {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 6px;
    pointer-events: none;
  }
  .brand-diamond { flex-shrink: 0; }
  .brand-name {
    font-size: 0.68rem;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--ev-text);
    white-space: nowrap;
  }

  .conn-badge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: var(--r-full);
    font-size: 0.65rem;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    border: 1px solid;
    flex-shrink: 0;
  }
  .conn-badge.online  { background: var(--green-dim); color: var(--green); border-color: var(--green); }
  .conn-badge.offline { background: var(--red-dim);   color: var(--red);   border-color: var(--red); }
  .conn-dot {
    width: 5px; height: 5px;
    border-radius: 50%;
    background: currentColor;
  }
  .conn-badge.online .conn-dot { animation: pulse-dot 2s ease-in-out infinite; }

  /* ── Session info bar (below nav) ── */
  .session-info-bar {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-4);
    border-bottom: 1px solid var(--ev-border);
    flex-shrink: 0;
    min-height: 36px;
  }
  .vp-badge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 0.6rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--ev-blue);
    background: rgba(154,209,255,0.1);
    padding: 2px 7px;
    border-radius: var(--r-full);
    flex-shrink: 0;
  }
  .session-type-tag {
    font-size: 0.6rem;
    font-weight: 700;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    color: var(--blue-bright);
    background: rgba(154,209,255,0.1);
    padding: 2px 7px;
    border-radius: var(--r-full);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .session-title-text {
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* ── Content ── */
  .content {
    flex: 1;
    overflow-y: auto;
    padding: var(--sp-4) var(--sp-5);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }

  .center-content {
    align-items: center;
    justify-content: center;
  }

  /* ── Timer zone ── */
  .timer-zone {
    display: flex;
    justify-content: center;
    padding: var(--sp-2) 0;
  }

  /* ── Level zone ── */
  .level-zone {
    padding: 0 var(--sp-2);
  }

  /* ── Controls pinned at bottom — never cut off ── */
  .controls-pinned {
    flex-shrink: 0;
    display: flex;
    justify-content: center;
    padding: var(--sp-2) var(--sp-5) calc(var(--sp-3) + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid var(--ev-border);
    background: var(--ev-black);
  }

  /* ── Stats ── */
  .stats-zone { margin-top: var(--sp-2); }

  /* ── Post actions ── */
  .post-actions {
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
    margin-top: var(--sp-2);
  }

  /* ── Interrupted (system-caused pause) ── */
  .interrupted-banner {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: 0.8rem;
    color: var(--ev-orange);
    background: rgba(245,158,11,0.1);
    border: 1px solid rgba(245,158,11,0.3);
    padding: var(--sp-3) var(--sp-4);
    border-radius: var(--r);
    margin-top: var(--sp-2);
  }

  /* ── Synced ── */
  .synced-msg {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: 0.8rem;
    color: var(--green);
    background: var(--green-dim);
    padding: var(--sp-3) var(--sp-4);
    border-radius: var(--r);
    flex-wrap: wrap;
  }
  .synced-check { font-size: 1.1rem; }
  code {
    font-family: var(--font-mono);
    font-size: 0.75rem;
    background: #002200;
    padding: 2px 6px;
    border-radius: var(--r-sm);
  }

  /* ── Stream done summary ── */
  .stream-done {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    background: var(--ev-blue-bg);
    border: 1px solid rgba(154,209,255,0.25);
    border-radius: var(--radius-md);
    font-size: 0.82rem;
    color: var(--ev-text-dim);
  }
  .stream-done.stream-failed {
    background: rgba(245,158,11,0.06);
    border-color: rgba(245,158,11,0.25);
    color: var(--ev-orange);
  }
  .stream-done-icon { color: var(--ev-blue); font-size: 1rem; }
  .stream-failed .stream-done-icon { color: var(--ev-orange); }

  /* ── Live Room row (open + share) ── */
  .live-room-row {
    display: flex;
    gap: 6px;
    width: 100%;
  }
  /* Main "Open Live Room" button — grows to fill */
  .btn-live-room-inline {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 12px;
    background: rgba(154,209,255,0.08);
    border: 1px solid rgba(154,209,255,0.3);
    border-radius: var(--radius-md);
    color: var(--ev-blue);
    font-family: var(--font-display);
    font-size: 0.92rem;
    font-weight: 700;
    cursor: pointer;
    transition: background 120ms, border-color 120ms;
    -webkit-tap-highlight-color: transparent;
  }
  .btn-live-room-inline:hover:not(:disabled) { background: rgba(154,209,255,0.14); border-color: var(--ev-blue); }
  .btn-live-room-inline:disabled { opacity: 0.55; cursor: not-allowed; }
  /* Share icon button — fixed square */
  .btn-live-room-share {
    flex-shrink: 0;
    width: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(154,209,255,0.06);
    border: 1px solid rgba(154,209,255,0.2);
    border-radius: var(--radius-md);
    color: var(--ev-blue);
    cursor: pointer;
    font-size: 0.9rem;
    transition: background 120ms, border-color 120ms;
    -webkit-tap-highlight-color: transparent;
  }
  .btn-live-room-share:hover:not(:disabled) { background: rgba(154,209,255,0.12); border-color: var(--ev-blue); }
  .btn-live-room-share:disabled { opacity: 0.55; cursor: not-allowed; }
  .live-room-icon { font-size: 1.05rem; }
  .live-room-error {
    margin: 0;
    font-size: 0.78rem;
    color: var(--ev-danger, #e5484d);
    text-align: center;
  }
  .share-confirm {
    margin: 0;
    font-size: 0.78rem;
    color: var(--ev-blue);
    text-align: center;
  }

  /* ── Sign-in to sync ── */
  .signin-sync-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 12px;
    background: var(--ev-blue-bg);
    border: 1px solid rgba(154,209,255,0.3);
    border-radius: var(--radius-md);
    color: var(--ev-blue);
    font-family: var(--font-display);
    font-size: 0.95rem;
    font-weight: 700;
    cursor: pointer;
    transition: background 120ms, border-color 120ms;
  }
  .signin-sync-btn:hover { background: rgba(154,209,255,0.15); border-color: var(--ev-blue); }
  .ev-icon { font-size: 1.1rem; }

  .signin-sync-hint {
    margin: 0;
    font-size: 0.78rem;
    color: var(--ev-text-dim);
    text-align: center;
    line-height: 1.5;
  }

  /* ── Loading ── */
  .loading-state, .uploading-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--sp-3);
    color: var(--text-muted);
    font-size: 0.875rem;
    padding: var(--sp-12) 0;
  }

  .spinner-lg {
    display: inline-block;
    width: 36px;
    height: 36px;
    border: 3px solid var(--border);
    border-top-color: var(--blue-bright);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  /* ── Error / permission cards ── */
  .error-card, .perm-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--sp-3);
    text-align: center;
    max-width: 360px;
    width: 100%;
  }
  .error-icon, .perm-icon { font-size: 2.5rem; }
  .error-card p, .perm-card p { font-size: 0.875rem; color: var(--text-dim); }

  .safari-note {
    background: #1a1000;
    border: 1px solid var(--orange);
    border-radius: var(--r);
    padding: var(--sp-3);
    font-size: 0.8rem;
    color: var(--orange);
    text-align: left;
    line-height: 1.5;
  }

  /* ── Warning box ── */
  .warn-box {
    background: #1a1000;
    border: 1px solid var(--orange);
    border-radius: var(--r);
    padding: var(--sp-3) var(--sp-4);
    font-size: 0.78rem;
    color: var(--orange);
    line-height: 1.5;
  }

  .keychain-error-banner {
    background: var(--red-dim, #2a0a0a);
    border-bottom: 1px solid var(--red, #e05555);
    padding: 8px 16px;
    font-size: 0.78rem;
    color: var(--red, #e05555);
    line-height: 1.5;
    flex-shrink: 0;
  }

</style>
