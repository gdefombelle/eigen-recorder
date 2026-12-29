<script lang="ts">
  import '../app.css';
  import type { Snippet } from 'svelte';
  import { onMount } from 'svelte';
  import { recorderStore } from '$lib/recorder/recorderStore';
  import { initAuth, isAuthenticated, setAuthReady } from '$lib/auth/auth';
  import { silentRefresh, startAuthLifecycle } from '$lib/auth/pkceFlow';
  import { loadConfig } from '$lib/auth/config';
  import { loadLang, langStore, t } from '$lib/i18n/index';
  import { isIOS } from '$lib/platform';
  import { afterNavigate, goto } from '$app/navigation';
  import { offlineStorage } from '$lib/recorder/offlineStorage';
  import { parseVisitLink, setVisitContext, visitBlocked, visitDestination, type VisitDraft, type VisitRequest } from '$lib/visits';
  import { page } from '$app/stores';

  // vite-plugin-pwa does not auto-inject the manifest <link> or the SW
  // registration script into SvelteKit's output (its HTML-transform hook
  // never runs on adapter-static's prerendered app.html) — both must be
  // wired up manually here, or Chrome never sees a valid PWA to install.
  import { pwaInfo } from 'virtual:pwa-info';
  import { useRegisterSW } from 'virtual:pwa-register/svelte';

  let { children }: { children: Snippet } = $props();

  const manifestLinkTag = pwaInfo?.webManifest?.linkTag ?? '';
  useRegisterSW({ immediate: true });

  const visit = $state({ draft: null as VisitDraft | null, localOnly: false });
  setVisitContext(visit);
  afterNavigate(({ to }) => {
    if (to?.url.pathname !== '/recorder/new') visit.draft = null;
    if (to?.url.pathname !== '/recorder/offline') visit.localOnly = false;
  });

  let pendingVisit: VisitRequest | null = null;
  let notice = $state('');
  let noticeTimer: ReturnType<typeof setTimeout>;

  function showNotice(message: string) {
    clearTimeout(noticeTimer);
    notice = message;
    noticeTimer = setTimeout(() => { notice = ''; }, 6000);
  }

  async function receiveLink({ url }: { url: string }) {
    const request = parseVisitLink(url);
    if (!request) return;
    pendingVisit = null;
    if (visitBlocked($recorderStore.state)) {
      showNotice(t().recorder.visitBusy);
      return;
    }
    pendingVisit = request;
    try {
      const sessions = await offlineStorage.getAllSessions();
      if (pendingVisit !== request) return;
      if (visitBlocked($recorderStore.state)) {
        showNotice(t().recorder.visitBusy);
        return;
      }
      const target = visitDestination(request, sessions);
      visit.draft = target.draft;
      visit.localOnly = target.localOnly;
      notice = '';
      await goto(target.path);
      if (pendingVisit === request && target.localOnly) showNotice(t().recorder.visitMissing);
    } catch {
      if (pendingVisit === request) showNotice(t().recorder.visitUnavailable);
    } finally {
      if (pendingVisit === request) pendingVisit = null;
    }
  }

  onMount(() => {
    loadConfig();
    initAuth();
    loadLang();
    recorderStore.init();

    // Restore the session BEFORE the UI concludes the user is logged out.
    // authReady stays false until this settles, so gates can show a restoring
    // state instead of locking out a user whose refresh is still in flight.
    (async () => {
      try {
        if (!isAuthenticated()) await silentRefresh();
      } catch {
        /* transient — the reactive 401 path retries */
      } finally {
        setAuthReady(true);
      }
    })();

    // Re-validate on every return to the foreground (iOS resume / tab focus).
    const stopAuth = startAuthLifecycle();
    const listener = isIOS()
      ? import('@capacitor/app').then(({ App }) => App.addListener('appUrlOpen', receiveLink))
      : null;
    return () => {
      pendingVisit = null;
      stopAuth();
      clearTimeout(noticeTimer);
      void listener?.then(handle => handle.remove());
    };
  });

  let currentPath = $derived($page.url.pathname);

  // $langStore accessed here so navItems re-renders on language change
  let navItems = $derived((() => {
    const _l = $langStore; // reactive dependency
    return [
      { href: '/recorder',         label: 'Home',                 icon: '◈' },
      { href: '/recorder/offline', label: t().recorder.sessions,  icon: '📂' },
      { href: '/settings',         label: t().settings.pageTitle, icon: '⚙' },
    ];
  })());

  // Full-screen on session/new page — hide nav
  let hideNav = $derived(
    currentPath.startsWith('/recorder/session/') ||
    currentPath.startsWith('/recorder/new') ||
    currentPath.startsWith('/auth')
  );
</script>

<svelte:head>
  {@html manifestLinkTag}
</svelte:head>

<div class="app-shell">
  {@render children()}
  {#if notice}
    <div class="visit-notice" role="status">{notice}</div>
  {/if}

  {#if !hideNav}
    <nav class="bottom-nav">
      {#each navItems as item}
        <a
          href={item.href}
          class="nav-item"
          class:active={item.href === '/recorder'
            ? currentPath === '/recorder'
            : currentPath.startsWith(item.href)}
        >
          <span class="nav-icon">{item.icon}</span>
          <span class="nav-label">{item.label}</span>
        </a>
      {/each}
    </nav>
  {/if}
</div>

<style>
  .app-shell {
    display: flex;
    flex-direction: column;
    height: 100dvh;
    overflow: hidden;
  }

  .visit-notice {
    position: fixed;
    z-index: 1000;
    inset: calc(env(safe-area-inset-top, 0px) + var(--sp-3)) var(--sp-4) auto;
    padding: var(--sp-4);
    border-radius: var(--radius-md);
    background: var(--bg-card);
    color: var(--ev-text);
    border: 1px solid var(--ev-blue);
    box-shadow: var(--shadow-md);
    pointer-events: none;
  }

  .bottom-nav {
    display: flex;
    align-items: stretch;
    border-top: 1px solid var(--border-dim);
    background: var(--bg-2);
    flex-shrink: 0;
    padding-bottom: env(safe-area-inset-bottom, 0);
  }

  .nav-item {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    padding: var(--sp-2) var(--sp-1);
    text-decoration: none;
    color: var(--text-muted);
    transition: color var(--t);
    -webkit-tap-highlight-color: transparent;
    min-height: 52px;
  }
  .nav-item:hover  { color: var(--text-dim); }
  .nav-item.active { color: var(--blue-bright); }

  .nav-icon  { font-size: 1.2rem; }
  .nav-label { font-size: 0.62rem; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; }

  :global(main) {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
    display: flex;
    flex-direction: column;
  }
</style>
