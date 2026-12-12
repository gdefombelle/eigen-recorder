// recognition — how attachments are read once they reach the server.
// 'auto' (default): the server detects printed vs handwritten pages and picks OCR or HWR.
// Kept on the device only; sent with each upload as the multipart field `recognition`.

import { writable, get } from 'svelte/store';

export type Recognition = 'auto' | 'ocr' | 'hwr' | 'off';
export const RECOGNITIONS: readonly Recognition[] = ['auto', 'ocr', 'hwr', 'off'];

const KEY = 'ev_attachment_recognition';

export function parseRecognition(value: string | null | undefined): Recognition {
  return RECOGNITIONS.includes(value as Recognition) ? (value as Recognition) : 'auto';
}

function _load(): Recognition {
  if (typeof localStorage === 'undefined') return 'auto';
  try { return parseRecognition(localStorage.getItem(KEY)); } catch { return 'auto'; }
}

const _store = writable<Recognition>(_load());

export const recognitionStore = { subscribe: _store.subscribe };

export function getRecognition(): Recognition { return get(_store); }

export function setRecognition(value: Recognition): void {
  _store.set(value);
  try { localStorage.setItem(KEY, value); } catch { /* ignore */ }
}
