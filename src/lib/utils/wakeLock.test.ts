import { beforeEach, describe, expect, it, vi } from 'vitest';

const setKeepAwake = vi.fn(async (_options: { enabled: boolean }) => {});
let native = true;
vi.mock('$lib/platform', () => ({ isNative: () => native }));
vi.mock('$lib/plugins/eigenAudio', () => ({ EigenAudio: { setKeepAwake } }));

function sentinel() {
  const lock = { released: false, release: vi.fn(async () => { lock.released = true; }) };
  return lock;
}

async function load() {
  vi.resetModules();
  return import('./wakeLock');
}

describe('wakeLock', () => {
  beforeEach(() => {
    setKeepAwake.mockClear();
    native = true;
  });

  it('turns the native keep-awake off on release, even after a web lock replaced it', async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new Error('NotAllowedError'))
      .mockResolvedValue(sentinel());
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
    const wake = await load();

    await wake.acquireWakeLock();          // web refused → native on
    expect(setKeepAwake).toHaveBeenLastCalledWith({ enabled: true });
    await wake.reacquireIfNeeded(true);    // back to foreground: the web lock now works
    await wake.releaseWakeLock();          // leaving the recorder
    expect(setKeepAwake).toHaveBeenLastCalledWith({ enabled: false });
  });

  it('drops a lock that arrives after the release', async () => {
    const lock = sentinel();
    let resolve: (value: unknown) => void = () => {};
    const request = vi.fn(() => new Promise((r) => { resolve = r; }));
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
    const wake = await load();

    const pending = wake.acquireWakeLock();
    await wake.releaseWakeLock();
    resolve(lock);
    await pending;
    expect(lock.release).toHaveBeenCalled();
  });

  it('does not call the native plugin on the web', async () => {
    native = false;
    Object.defineProperty(navigator, 'wakeLock', { value: { request: vi.fn(async () => sentinel()) }, configurable: true });
    const wake = await load();
    await wake.acquireWakeLock();
    await wake.releaseWakeLock();
    expect(setKeepAwake).not.toHaveBeenCalled();
  });
});
