import { describe, expect, it } from 'vitest';
import { addThread, candidatesFor, makeMain, recallThreads, rememberThreads, removeThread } from './threadChoice';

const threads = [
  { id: 'www', title: 'Site www', workspace_id: 'pytune' },
  { id: 'app', title: 'Appli web', workspace_id: 'pytune' },
  { id: 'tuner', title: 'PyTuner', workspace_id: 'pytune' },
  { id: 'perso', title: 'Notes perso', workspace_id: null },
];

function memory() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
}

describe('threadChoice', () => {
  it('keeps the first Thread as the main one and adds the others after it', () => {
    let ids = addThread([], 'app');
    ids = addThread(ids, 'www');
    ids = addThread(ids, 'www');
    expect(ids).toEqual(['app', 'www']);
    expect(makeMain(ids, 'www')).toEqual(['www', 'app']);
    expect(removeThread(ids, 'app')).toEqual(['www']);
  });

  it('offers only Threads of the main Thread scope, and searches by title', () => {
    expect(candidatesFor(threads, []).map((t) => t.id)).toEqual(['www', 'app', 'tuner', 'perso']);
    expect(candidatesFor(threads, ['app']).map((t) => t.id)).toEqual(['www', 'tuner']);
    expect(candidatesFor(threads, ['perso']).map((t) => t.id)).toEqual([]);
    expect(candidatesFor(threads, ['app'], 'tun').map((t) => t.id)).toEqual(['tuner']);
  });

  it('remembers the last choice and drops Threads that are gone or out of scope', () => {
    const storage = memory();
    rememberThreads(['app', 'gone', 'perso', 'tuner'], storage);
    expect(recallThreads(threads, storage)).toEqual(['app', 'tuner']);
    expect(recallThreads([], storage)).toEqual([]);
    storage.setItem('ev_last_threads', 'not json');
    expect(recallThreads(threads, storage)).toEqual([]);
  });
});
