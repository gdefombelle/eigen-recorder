// Screen wake lock — keeps the display on during recording and pause, and only then.
//
// Primary: Screen Wake Lock API (navigator.wakeLock) — Chrome 84+, Safari 16.4+,
//          WKWebView 16.4+ (works in the Capacitor iOS app on iOS 16.4+).
// Fallback: EigenAudio.setKeepAwake() → UIApplication.isIdleTimerDisabled
//           for iOS < 16.4 native builds.
//
// The native fallback keeps the whole app awake, on every screen, until it is turned off. So:
// - `wanted` records what the recorder asked last; a request that resolves after a release is
//   dropped at once (acquire and release are async and can cross);
// - releasing always turns the native keep-awake off on native builds, even if a later web lock
//   replaced it, so the screen can sleep again outside the recorder.
//
// The browser releases the web lock when the app goes to background.
// Call reacquireIfNeeded() on the visibilitychange event to re-take it.

import { isNative } from '$lib/platform';
import { EigenAudio } from '$lib/plugins/eigenAudio';

let _lock: WakeLockSentinel | null = null;
let _wanted = false;

async function setNative(enabled: boolean): Promise<void> {
  try { await EigenAudio.setKeepAwake({ enabled }); } catch { /* non-critical */ }
}

export async function acquireWakeLock(): Promise<void> {
  _wanted = true;
  if (_lock && !_lock.released) return; // already held

  if ('wakeLock' in navigator) {
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!_wanted) {
        try { await lock.release(); } catch { /* ignore */ }
        return;
      }
      _lock = lock;
      return;
    } catch {
      // Denied (e.g. battery saver mode) or not available — try native fallback
    }
  }

  if (isNative()) {
    await setNative(true);
    if (!_wanted) await setNative(false);
  }
}

export async function releaseWakeLock(): Promise<void> {
  _wanted = false;
  const lock = _lock;
  _lock = null;
  if (lock) {
    try { await lock.release(); } catch { /* ignore */ }
  }
  if (isNative()) await setNative(false);
}

// Call on document visibilitychange: browser releases lock when app goes to
// background, so we must re-acquire when it comes back to the foreground.
export async function reacquireIfNeeded(shouldBeActive: boolean): Promise<void> {
  if (!shouldBeActive) return;
  if (!_lock || _lock.released) {
    await acquireWakeLock();
  }
}
