<script lang="ts">
  import { page } from '$app/stores';
  import RecorderMiniK7 from '$lib/components/RecorderMiniK7.svelte';

  let localSessionId = $derived($page.params.localSessionId ?? '');
</script>

<svelte:head>
  <title>Recording — Eigen Pocket</title>
</svelte:head>

<!-- Full-screen — no padding wrapper, RecorderMiniK7 owns the layout -->
{#key localSessionId}
  <RecorderMiniK7 {localSessionId} />
{/key}
