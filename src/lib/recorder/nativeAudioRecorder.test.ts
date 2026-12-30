/**
 * Regression test for the silent pause/resume failure Gabriel hit on a flight:
 * tapped Resume after Pause, the UI kept showing an active recording, but the
 * transcript came back empty and the session was stuck in recording_offline
 * with no duration_ms — i.e. finalization never ran because stopRecording()
 * never actually got called on real audio.
 *
 * Root cause, confirmed in EigenAudioPlugin.swift:
 *  - resumeRecording() called `recorder?.record()` (AVAudioRecorder.record()
 *    returns Bool) WITHOUT checking the result, and always `call.resolve()`.
 *  - It never reactivated the AVAudioSession before resuming, so a resume
 *    after iOS tore the session down during the pause (interruption, or the
 *    OS reclaiming it in the background) was guaranteed to fail — silently.
 *  - NativeAudioRecorder.resume() then made it worse: `.catch(() => {})`
 *    swallowed whatever did come back, so the JS layer had no way to know
 *    even if the plugin DID start rejecting.
 *
 * The fix makes resumeRecording() reject on either failure (see
 * EigenAudioPlugin.swift, Swift-side — not reproducible from Vitest) and
 * makes the JS wrapper propagate instead of swallow. This test pins the JS
 * half: the one Vitest can actually exercise.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockResumeRecording = vi.fn();
const mockPauseRecording  = vi.fn();
const mockStartRecording  = vi.fn().mockResolvedValue(undefined);
const mockAddListener     = vi.fn().mockResolvedValue({ remove: vi.fn() });
const mockGetElapsedMs    = vi.fn();
const mockStopRecording   = vi.fn();
const mockImport          = vi.fn();
const removeListener      = vi.fn();

vi.mock('./nativeChunks', () => ({
  importNativeChunks: (...args: unknown[]) => mockImport(...args),
}));

vi.mock('$lib/plugins/eigenAudio', () => ({
  EigenAudio: {
    requestPermission: vi.fn(),
    startRecording:    (...args: unknown[]) => mockStartRecording(...args),
    pauseRecording:    (...args: unknown[]) => mockPauseRecording(...args),
    resumeRecording:   (...args: unknown[]) => mockResumeRecording(...args),
    stopRecording:     () => mockStopRecording(),
    getElapsedMs:      (...args: unknown[]) => mockGetElapsedMs(...args),
    getMicLevel:       vi.fn(),
    mergeChunks:       vi.fn(),
    addListener:       (...args: unknown[]) => mockAddListener(...args),
  },
}));

import { NativeAudioRecorder } from './nativeAudioRecorder';

beforeEach(() => {
  mockResumeRecording.mockReset();
  mockPauseRecording.mockReset();
  mockStartRecording.mockReset().mockResolvedValue(undefined);
  mockAddListener.mockReset().mockResolvedValue({ remove: removeListener });
  removeListener.mockReset().mockResolvedValue(undefined);
  mockStopRecording.mockReset().mockResolvedValue({ durationMs: 12002 });
  mockImport.mockReset().mockResolvedValue({ failed: [], endMs: 12000 });
});

describe('NativeAudioRecorder.start() — Voice Processing I/O plumbing', () => {
  it('passes voiceProcessing through and forces mono (stereo: false) when enabled', async () => {
    const recorder = new NativeAudioRecorder();

    await recorder.start('session-1', 5000, true);

    recorder.release();
    expect(mockStartRecording).toHaveBeenCalledWith(expect.objectContaining({
      voiceProcessing: true,
      stereo:          false,
    }));
  });

  it('defaults to stereo capture with voiceProcessing off', async () => {
    const recorder = new NativeAudioRecorder();

    await recorder.start('session-1', 5000);

    recorder.release();
    expect(mockStartRecording).toHaveBeenCalledWith(expect.objectContaining({
      voiceProcessing: false,
      stereo:          true,
    }));
  });
});

describe('NativeAudioRecorder.resume() — propagates native failure', () => {
  it('rejects when the plugin rejects (declined resume / dead audio session)', async () => {
    mockResumeRecording.mockRejectedValue(
      Object.assign(new Error('The system declined to resume recording.'), { code: 'RECORD_FAILED' }),
    );
    const recorder = new NativeAudioRecorder();

    await expect(recorder.resume()).rejects.toThrow('The system declined to resume recording.');
  });

  it('resolves when the plugin actually resumed', async () => {
    mockResumeRecording.mockResolvedValue(undefined);
    const recorder = new NativeAudioRecorder();

    await expect(recorder.resume()).resolves.toBeUndefined();
  });
});

describe('NativeAudioRecorder.pause() — propagates native failure too', () => {
  it('rejects when the plugin rejects', async () => {
    mockPauseRecording.mockRejectedValue(new Error('No active recorder.'));
    const recorder = new NativeAudioRecorder();

    await expect(recorder.pause()).rejects.toThrow('No active recorder.');
  });
});


describe('NativeAudioRecorder.refreshElapsedMs() — attachment placement', () => {
  it('reads the native clock now instead of the 80 ms-polled cache, which can be stale behind the camera', async () => {
    const recorder = new NativeAudioRecorder();
    expect(recorder.getElapsedMs()).toBe(0);              // cache never polled (timers frozen)
    mockGetElapsedMs.mockResolvedValue({ value: 46_300 });

    expect(await recorder.refreshElapsedMs()).toBe(46_300);
    expect(recorder.getElapsedMs()).toBe(46_300);         // cache refreshed too
  });

  it('falls back to the last known value when the plugin cannot answer', async () => {
    const recorder = new NativeAudioRecorder();
    mockGetElapsedMs.mockResolvedValueOnce({ value: 10_000 });
    await recorder.refreshElapsedMs();
    mockGetElapsedMs.mockRejectedValueOnce(new Error('plugin gone'));

    expect(await recorder.refreshElapsedMs()).toBe(10_000);
  });
});

describe('native file notifications and manifest catch-up', () => {
  function listener(event: string) {
    return mockAddListener.mock.calls.find(([key]) => key === event)![1];
  }

  it('imports only this session’s files, then checks the manifest after the last file is closed', async () => {
    const recorder = new NativeAudioRecorder();
    recorder.onStored = vi.fn();
    recorder.onChunk = vi.fn();
    recorder.onStop = vi.fn();
    await recorder.start('visit', 30_000);
    const saved = listener('chunkSaved');
    saved({ sessionId: 'other', index: 0 });
    expect(mockImport).not.toHaveBeenCalled();
    saved({ sessionId: 'visit', index: 1 });
    expect(mockImport).toHaveBeenCalledWith('visit', { index: 1, onStored: recorder.onStored });
    await recorder.stop();
    saved({ sessionId: 'visit', index: 2 });
    expect(mockImport).toHaveBeenCalledTimes(2);
    expect(mockImport).toHaveBeenLastCalledWith('visit', { onStored: recorder.onStored });
    expect(removeListener).toHaveBeenCalledTimes(4);
    expect(removeListener.mock.invocationCallOrder[3]).toBeLessThan(mockStopRecording.mock.invocationCallOrder[0]);
    expect(mockStopRecording.mock.invocationCallOrder[0]).toBeLessThan(mockImport.mock.invocationCallOrder[1]);
    expect(recorder.onChunk).not.toHaveBeenCalled();
    expect(recorder.onStop).toHaveBeenCalledOnce();
    expect(recorder.getElapsedMs()).toBe(12000);
  });

  it('waits for the final import even if the WebView missed every notification', async () => {
    const recorder = new NativeAudioRecorder();
    recorder.onStop = vi.fn();
    await recorder.start('visit');
    let complete!: () => void;
    let importing!: () => void;
    const started = new Promise<void>(resolve => { importing = resolve; });
    mockImport.mockImplementationOnce(() => new Promise(resolve => {
      complete = () => resolve({ endMs: 12000, failed: [] });
      importing();
    }));
    const stopping = recorder.stop();
    await started;
    expect(recorder.onStop).not.toHaveBeenCalled();
    complete();
    await stopping;
    expect(recorder.onStop).toHaveBeenCalledOnce();
    expect(mockImport).toHaveBeenCalledOnce();
  });

  it('retries a transient read failure without ending the recording', async () => {
    const recorder = new NativeAudioRecorder();
    recorder.onError = vi.fn();
    await recorder.start('visit');
    mockImport.mockRejectedValueOnce(new Error('read unavailable'));
    listener('chunkSaved')({ sessionId: 'visit', index: 0 });
    await recorder.stop();
    expect(mockImport).toHaveBeenCalledTimes(2);
    expect(recorder.onError).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'unreadable file', failed: [1], endMs: 12000, writeFailed: false },
    { reason: 'native write failure', failed: [], endMs: 5000, writeFailed: true },
    { reason: 'empty manifest after capture', failed: [], endMs: 0, writeFailed: false },
  ])('signals $reason before completing stop', async ({ failed, endMs, writeFailed }) => {
    const recorder = new NativeAudioRecorder();
    const events: string[] = [];
    recorder.onError = () => events.push('error');
    recorder.onStop = () => events.push('stop');
    await recorder.start('visit');
    mockStopRecording.mockResolvedValueOnce({ durationMs: 12000, writeFailed });
    mockImport.mockResolvedValueOnce({ failed, endMs });
    await recorder.stop();
    expect(events).toEqual(['error', 'stop']);
    expect(recorder.failedIndexes).toEqual(failed);
  });

  it('still imports the available files when the native stop fails', async () => {
    const recorder = new NativeAudioRecorder();
    recorder.onError = vi.fn();
    await recorder.start('visit');
    mockStopRecording.mockRejectedValueOnce(new Error('stop failed'));
    await recorder.stop();
    expect(mockImport).toHaveBeenCalledOnce();
    expect(recorder.getElapsedMs()).toBe(12000);
    expect(recorder.onError).toHaveBeenCalledOnce();
  });

  it('retains the file listener through pause, incoming calls and both kinds of resume', async () => {
    const recorder = new NativeAudioRecorder();
    const events: string[] = [];
    recorder.onInterrupted = () => events.push('call');
    recorder.onAutoResumed = () => events.push('automatic');
    recorder.onInterruptionEnded = () => events.push('manual');
    await recorder.start('visit');
    await recorder.pause();
    await recorder.resume();
    listener('recordingInterrupted')({ elapsedMs: 30001 });
    expect(recorder.getElapsedMs()).toBe(30001);
    listener('recordingResumed')();
    listener('recordingInterrupted')();
    listener('recordingInterruptionEnded')({ canAutoResume: false });
    await recorder.resume();
    listener('chunkSaved')({ sessionId: 'visit', index: 2 });
    expect(events).toEqual(['call', 'automatic', 'call', 'manual']);
    expect(mockPauseRecording).toHaveBeenCalledOnce();
    expect(mockResumeRecording).toHaveBeenCalledTimes(2);
    expect(mockImport).toHaveBeenCalledWith('visit', expect.objectContaining({ index: 2 }));
    await recorder.stop();
  });
});
