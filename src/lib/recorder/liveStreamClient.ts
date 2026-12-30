// LiveStreamClient — WebSocket transport for real-time PCM16 audio streaming.
//
// Protocol (per frame):
//   1. JSON  → { type: "audio_frame_meta", ... }
//   2. Binary → raw PCM16 little-endian ArrayBuffer
//
// Connection lifecycle:
//   idle → connecting → streaming ↔ reconnecting → failed
//
// Keep sent but unconfirmed frames for replay. Only frame_ack confirms receipt;
// the reconnect hello's next_frame_index merely tells us where to resume.
// A complete stream needs a final cumulative acknowledgment and no lost frames.
//
// Backend contract:
//   session_hello (reconnect)  →  { is_reconnect:true, resume_from_frame_index:N }
//   server hello ACK           →  { type:"ack", next_frame_index:N }
//   server frame_ack           →  { type:"frame_ack", last_frame_index:N }
//   server fatal               →  { type:"fatal", code:"realtime_resume_unavailable" }

import { FRAME_DURATION_MS, LIVE_SAMPLE_RATE } from './pcmCapture';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type LiveStreamState = 'idle' | 'connecting' | 'streaming' | 'reconnecting' | 'failed';

export interface FrameMeta {
  frameIndex: number;
  startMs:    number;
  endMs:      number;
}

export interface LiveStreamStats {
  framesSent:    number;
  framesDropped: number;  // lost due to buffer overflow (unrecoverable)
  framesPending: number;  // in local buffer, not yet sent
  framesUnacked: number;  // sent to server, awaiting frame_ack
  lastAckIndex:  number;  // last frame index confirmed by server (-1 = no ACK)
}

// ---------------------------------------------------------------------------
// URL builder
// ---------------------------------------------------------------------------

function getWsBase(): string {
  // import.meta.env.DEV is a Vite build-time boolean:
  //   • true  in `vite dev` — route through the /ws Vite proxy to localhost:8100
  //   • false in production builds (deployed PWA, iOS Capacitor)
  if (import.meta.env.DEV) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }
  return 'wss://api.eigenvertex.com';
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const RECONNECT_WINDOW_MS = 40_000; // server discards the stream after 45 seconds
const RECONNECT_DELAY_MS  = 1_500;
const CONNECT_TIMEOUT_MS  = 8_000;
const ACK_WAIT_TIMEOUT_MS = 15_000;
const HELLO_ACK_TIMEOUT_MS = 5_000;

// Back-pressure threshold on the socket kernel send buffer.
const MAX_BUFFERED_BYTES  = 512_000;   // 512 KB

// Local frame buffer bounds. ~300 frames × 10 240 bytes ≈ 3 MB — safe on iOS.
const MAX_PENDING_FRAMES  = 300;       // ~96 s at 320 ms/frame
const MAX_PENDING_BYTES   = 3_000_000;

// Eviction is a loss even if the server later acknowledges a higher index.
const MAX_UNACKED_FRAMES  = 400;       // ~128 s at 320 ms/frame

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

interface PendingFrame {
  pcm:  ArrayBuffer;
  meta: FrameMeta;
}

// ---------------------------------------------------------------------------
// LiveStreamClient
// ---------------------------------------------------------------------------

export class LiveStreamClient {
  private ws:                 WebSocket | null = null;
  private _state:             LiveStreamState  = 'idle';
  private _closed = false;
  private _fatalCode: string | null = null;
  private _pending: PendingFrame[] = [];
  private _pendingBytes = 0;
  private _unacked = new Map<number, PendingFrame>();
  private _lastProducedIndex = -1;
  private _lastSentFrameIndex = -1;
  private _lastAckIndex = -1;
  private _framesSent = 0;
  private _framesDropped = 0;
  private _reconnectUntil = 0;
  private _retryTimer?: ReturnType<typeof setTimeout>;
  private _deadlineTimer?: ReturnType<typeof setTimeout>;
  private _socketTimer?: ReturnType<typeof setTimeout>;
  private _drainTimer?: ReturnType<typeof setTimeout>;
  private _commitTimer?: ReturnType<typeof setTimeout>;
  private _resolveCommit?: (complete: boolean) => void;

  // Callbacks
  onStateChange?:  (state: LiveStreamState) => void;
  onStats?:        (stats: LiveStreamStats) => void;
  onFrameDropped?: (totalDropped: number)   => void;
  onFatal?:        (code: string)           => void;

  constructor(
    private readonly sessionId: string,
    private readonly deviceId:  string,
  ) {}

  get state():         LiveStreamState { return this._state; }
  get droppedFrames(): number          { return this._framesDropped; }
  get fatalCode():     string | null   { return this._fatalCode; }
  get stats():         LiveStreamStats {
    return {
      framesSent:    this._framesSent,
      framesDropped: this._framesDropped,
      framesPending: this._pending.length,
      framesUnacked: this._unacked.size,
      lastAckIndex:  this._lastAckIndex,
    };
  }

  // The recorder creates one client per capture. Capture starts after the first hello.
  connect(): Promise<void> {
    this._setState('connecting');
    return this._openSocket(false);
  }

  sendFrame(pcm: ArrayBuffer, meta: FrameMeta): void {
    if (this._closed || this._state === 'failed') return;
    if (meta.frameIndex !== this._lastProducedIndex + 1) {
      this._fail('non_contiguous_frames');
      return;
    }
    this._lastProducedIndex = meta.frameIndex;
    // A newly produced frame must never overtake a replay or a saturated socket.
    this._pending.push({ pcm, meta });
    this._pendingBytes += pcm.byteLength;
    this._limitPending();
    this._drainPending();
    if (this._pending.length) this.onStats?.(this.stats);
  }

  commitAndClose(): Promise<boolean> {
    if (this._closed || this._resolveCommit) return Promise.resolve(false);
    return new Promise(resolve => {
      this._resolveCommit = resolve;
      this._drainPending();
      this._checkCommit();
    });
  }

  close(): void {
    this._closed = true;
    this._clearTimers();
    this._disconnect();
    this._setState('idle');
    this._resolveCommit?.(false);
    this._resolveCommit = undefined;
  }

  private _checkCommit(): void {
    if (!this._resolveCommit) return;
    if (this._state === 'failed' || this._state === 'idle') {
      this.close();
      return;
    }
    // A reconnect has its own absolute deadline. Once streaming, bound both
    // congestion and the wait for frame_ack, even if no ACK has ever arrived.
    if (this._state !== 'streaming') return;
    if (this._pending.length || this._unacked.size) {
      this._commitTimer ??= setTimeout(() => this._commit(false), ACK_WAIT_TIMEOUT_MS);
      return;
    }
    this._commit(this._lastProducedIndex >= 0 && this._lastAckIndex === this._lastProducedIndex
      && this._framesDropped === 0);
  }

  private _commit(complete: boolean): void {
    const resolve = this._resolveCommit;
    if (!resolve) return;
    this._resolveCommit = undefined;
    const ws = this.ws;
    let sent = false;
    if (ws?.readyState === WebSocket.OPEN && this._state === 'streaming') {
      try {
        ws.send(JSON.stringify({
          type: 'session_commit', session_id: this.sessionId, device_id: this.deviceId,
        }));
        sent = ws.readyState === WebSocket.OPEN && !this._fatalCode;
      } catch {
        // Device stop is still attempted separately by the recorder.
      }
    }
    this.close();
    resolve(complete && sent);
  }

  private _noteLoss(): void {
    this._framesDropped++;
    this.onFrameDropped?.(this._framesDropped);
  }

  private _limitPending(): void {
    while (this._pending.length > MAX_PENDING_FRAMES || this._pendingBytes > MAX_PENDING_BYTES) {
      this._pendingBytes -= this._pending.shift()!.pcm.byteLength;
      this._noteLoss();
    }
  }

  private _drainPending(): void {
    const ws = this.ws;
    if (this._state !== 'streaming' || ws?.readyState !== WebSocket.OPEN) return;
    while (this._pending.length > 0) {
      if (ws.bufferedAmount >= MAX_BUFFERED_BYTES) {
        this._drainTimer ??= setTimeout(() => {
          this._drainTimer = undefined;
          this._drainPending();
        }, 50);
        return;
      }
      const frame = this._pending.shift()!;
      const { meta, pcm } = frame;
      this._pendingBytes -= pcm.byteLength;
      this._unacked.set(meta.frameIndex, frame);
      if (this._unacked.size > MAX_UNACKED_FRAMES) {
        this._unacked.delete(this._unacked.keys().next().value!);
        this._noteLoss();
      }
      try {
        ws.send(JSON.stringify({
          type: 'audio_frame_meta', session_id: this.sessionId, device_id: this.deviceId,
          frame_index: meta.frameIndex, sample_rate: LIVE_SAMPLE_RATE, channels: 1,
          encoding: 'pcm_s16le', duration_ms: FRAME_DURATION_MS,
          capture_started_ms: meta.startMs, capture_ended_ms: meta.endMs,
        }));
        this._lastSentFrameIndex = Math.max(this._lastSentFrameIndex, meta.frameIndex);
        ws.send(pcm);
      } catch {
        if (this.ws === ws) this._reconnect();
        return;
      }
      this._framesSent++;
      this.onStats?.(this.stats);
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    }
    this._checkCommit();
  }

  private _setState(state: LiveStreamState): void {
    this._state = state;
    this.onStateChange?.(state);
  }

  private _disconnect(): void {
    const ws = this.ws;
    this.ws = null; // Ignore delayed close, error and ACK events from this socket.
    clearTimeout(this._socketTimer);
    clearTimeout(this._drainTimer);
    this._drainTimer = undefined;
    ws?.close(1000, 'session_end');
  }

  private _clearTimers(): void {
    clearTimeout(this._retryTimer);
    clearTimeout(this._deadlineTimer);
    clearTimeout(this._commitTimer);
  }

  private _fail(code: string): void {
    this._fatalCode = code;
    this._clearTimers();
    this._disconnect();
    this._setState('failed');
    this.onFatal?.(code);
    this._checkCommit();
  }

  private _reconnect(): void {
    if (this._closed || this._fatalCode) return;
    this._disconnect();
    clearTimeout(this._commitTimer);
    this._commitTimer = undefined;
    if (this._unacked.size > 0) {
      this._pending = [...this._unacked.values(), ...this._pending];
      this._pendingBytes = this._pending.reduce((sum, f) => sum + f.pcm.byteLength, 0);
      this._unacked.clear();
      this._limitPending();
    }
    // Neither a failed TCP attempt nor an open socket without a resume ACK
    // extends the original grace period.
    if (!this._reconnectUntil) {
      this._reconnectUntil = Date.now() + RECONNECT_WINDOW_MS;
      this._deadlineTimer = setTimeout(() => this._fail('resume_timeout'), RECONNECT_WINDOW_MS);
    }
    if (Date.now() >= this._reconnectUntil) return this._fail('resume_timeout');
    this._setState('reconnecting');
    this._retryTimer = setTimeout(() => {
      if (Date.now() >= this._reconnectUntil) return this._fail('resume_timeout');
      void this._openSocket(true).catch(() => this._reconnect());
    }, RECONNECT_DELAY_MS);
  }

  private _openSocket(reconnect: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const url = getWsBase() + '/v1/knowledge-sessions/' + this.sessionId
        + '/audio-stream?device_id=' + encodeURIComponent(this.deviceId);
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let opened = false;
      const lost = () => {
        if (this.ws !== ws) return;
        this._disconnect();
        if (opened || reconnect) {
          this._reconnect();
          resolve();
        } else reject(new Error('WebSocket connection failed'));
      };
      this._socketTimer = setTimeout(lost, CONNECT_TIMEOUT_MS);
      ws.onerror = lost;
      ws.onclose = lost;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        clearTimeout(this._socketTimer);
        if (reconnect) {
          this._socketTimer = setTimeout(lost, HELLO_ACK_TIMEOUT_MS);
        }
        try {
          ws.send(JSON.stringify({
            type: 'session_hello', session_id: this.sessionId, device_id: this.deviceId,
            client_type: 'recorder_web', app_version: 'dev',
            audio_format: {
              encoding: 'pcm_s16le', sample_rate: LIVE_SAMPLE_RATE,
              channels: 1, frame_duration_ms: FRAME_DURATION_MS,
            },
            ...(reconnect ? { is_reconnect: true, resume_from_frame_index: this._lastAckIndex + 1 } : {}),
          }));
        } catch {
          lost();
          return;
        }
        opened = true;
        if (!reconnect) {
          this._setState('streaming');
          this._drainPending();
        }
        resolve();
      };
      ws.onmessage = event => {
        if (this.ws !== ws || typeof event.data !== 'string') return;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'fatal') {
          this._fail(typeof msg.code === 'string' ? msg.code : 'fatal');
          return;
        }
        if (msg.type === 'warning' && (msg.code === 'invalid_frame' || msg.code === 'invalid_message')) {
          this._fail(msg.code);
          return;
        }
        if (this._state === 'reconnecting' && msg.type === 'ack' && typeof msg.next_frame_index === 'number') {
          if (Date.now() >= this._reconnectUntil) return this._fail('resume_timeout');
          const next = msg.next_frame_index;
          if (!Number.isSafeInteger(next) || next < this._lastAckIndex + 1 || next > this._lastSentFrameIndex + 1) {
            return this._fail('invalid_resume_index');
          }
          clearTimeout(this._socketTimer);
          clearTimeout(this._deadlineTimer);
          this._reconnectUntil = 0;
          while (this._pending.length && this._pending[0].meta.frameIndex < next) {
            this._pendingBytes -= this._pending.shift()!.pcm.byteLength;
          }
          this._setState('streaming');
          this._drainPending();
          return;
        }
        if (this._state !== 'streaming' || msg.type !== 'frame_ack') return;
        const index = msg.last_frame_index;
        if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0
          || index > this._lastSentFrameIndex || index <= this._lastAckIndex) return;
        this._lastAckIndex = index;
        for (const i of this._unacked.keys()) {
          if (i <= index) this._unacked.delete(i);
        }
        this.onStats?.(this.stats);
        this._checkCommit();
      };
    });
  }
}
