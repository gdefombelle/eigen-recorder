// Threads chosen for a capture: an ordered list of ids, the first one is the main Thread.
// The last choice is remembered on this device so the Dictaphone files the next note there too.

export interface ThreadOption { id: string; title: string; workspace_id: string | null; }

const LAST_THREADS_KEY = 'ev_last_threads';

export function addThread(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids : [...ids, id];
}

export function removeThread(ids: string[], id: string): string[] {
  return ids.filter((item) => item !== id);
}

/** Make a Thread the main one: it moves to the front, the previous main one becomes a further Thread. */
export function makeMain(ids: string[], id: string): string[] {
  return ids.includes(id) ? [id, ...ids.filter((item) => item !== id)] : ids;
}

/**
 * Threads that can still be added. Further Threads share the main Thread's scope (same Topic, or
 * both private), as the backend requires; before a main Thread is chosen, any Thread fits.
 */
export function candidatesFor(threads: ThreadOption[], ids: string[], query = ''): ThreadOption[] {
  const main = threads.find((thread) => thread.id === ids[0]);
  const needle = query.trim().toLowerCase();
  return threads.filter((thread) =>
    !ids.includes(thread.id)
    && (!main || (thread.workspace_id ?? null) === (main.workspace_id ?? null))
    && (!needle || thread.title.toLowerCase().includes(needle)));
}

export function rememberThreads(ids: string[], storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  try { storage?.setItem(LAST_THREADS_KEY, JSON.stringify(ids)); } catch { /* private mode: not remembered */ }
}

/** The last choice, restricted to Threads that are still active and in scope. */
export function recallThreads(threads: ThreadOption[], storage: Pick<Storage, 'getItem'> | null = safeStorage()): string[] {
  let saved: unknown = [];
  try { saved = JSON.parse(storage?.getItem(LAST_THREADS_KEY) ?? '[]'); } catch { saved = []; }
  if (!Array.isArray(saved)) return [];
  let ids: string[] = [];
  for (const id of saved) {
    if (typeof id !== 'string') continue;
    if (ids.length === 0 ? threads.some((thread) => thread.id === id) : candidatesFor(threads, ids).some((thread) => thread.id === id)) {
      ids = addThread(ids, id);
    }
  }
  return ids;
}

function safeStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}
