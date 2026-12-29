import { createContext } from 'svelte';
import type { LocalKnowledgeSession, RecorderState } from './recorder/types';

export interface VisitReference {
  id: string;
  piano?: number;
}

export interface VisitDraft extends VisitReference {
  action: 'record';
  title?: string;
  participants?: string[];
}

export type VisitRequest = VisitDraft | { action: 'open'; id: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseVisitLink(url: string): VisitRequest | null {
  // Room for both fields even when every Unicode character is percent-encoded.
  if (url.length > 4096 || url.includes('#')) return null;
  const match = /^eigenvertex-recorder:\/\/visit\/(open|record)\?/.exec(url);
  if (!match) return null;
  const params = new URLSearchParams(url.slice(match[0].length));
  function single(key: string) {
    const values = params.getAll(key);
    return values.length === 1 ? values[0] : undefined;
  }

  const id = single('id')?.toLowerCase();
  if (single('v') !== '1' || !id || !uuid.test(id)) return null;
  if (match[1] === 'open') return { action: 'open', id };

  const draft: VisitDraft = { action: 'record', id };
  const clean = (s: string) => s.trim().replace(/\s+/gu, ' ');
  const validText = (s: string) => !/[\u0000-\u001f\u007f\ufffd]/u.test(s);
  const title = clean(single('title') ?? '');
  if (title && validText(title) && [...title].length <= 120) draft.title = title;
  const names = single('with');
  if (names && validText(names) && [...names].length <= 200) {
    const participants = names.split(',').map(clean).filter(Boolean);
    if (participants.length) draft.participants = participants;
  }
  const piano = single('piano');
  if (piano && /^[1-9]\d*$/.test(piano) && Number.isSafeInteger(Number(piano))) {
    draft.piano = Number(piano);
  }
  return draft;
}

export function visitBlocked(state: RecorderState): boolean {
  return state === 'creating_local_session' || state === 'recording_offline'
    || state === 'paused' || state === 'stopping';
}

// No customer data in navigation history or persistent storage before a gesture.
export const [getVisitContext, setVisitContext] = createContext<{
  draft: VisitDraft | null;
  localOnly: boolean;
}>();

export function visitDestination(
  request: VisitRequest,
  newestFirst: Pick<LocalKnowledgeSession, 'local_session_id' | 'metadata'>[],
) {
  const match = newestFirst.find(session => session.metadata?.external_visit?.id === request.id);
  if (match) return { path: '/recorder/session/' + match.local_session_id, draft: null, localOnly: false };
  if (request.action === 'open') return { path: '/recorder/offline', draft: null, localOnly: true };
  return { path: '/recorder/new', draft: request, localOnly: false };
}
