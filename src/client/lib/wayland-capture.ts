import type { InputEvent } from '../../shared/protocol.js';
import type { ControlBridge, OpenControlBridge } from './online-control.js';

const MAX_PIXELS_BYTES = 1280 * 720 * 4;
const HEADER_BYTES = 12;
const MAX_AXIS = 1280;
const CAPTURE_FPS = 15;

type WaylandWindow = Window & {
  __screenInviteDesktopToken__?: string;
  __screenInviteWaylandCapture__?: boolean;
};

export function waylandCaptureAvailable(): boolean {
  const current = window as WaylandWindow;
  return (
    current.__screenInviteWaylandCapture__ === true &&
    Boolean(current.__screenInviteDesktopToken__) &&
    location.protocol === 'http:' &&
    location.hostname === 'localhost'
  );
}

function id(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/** One local portal session supplies both the video and the input geometry. */
export class WaylandCapture implements ControlBridge {
  available = false;
  reason = 'Waiting for the Wayland capture source.';
  private readonly sessionId = id();
  private readonly guestId = id();
  private readonly socket: WebSocket;
  private readonly canvas = document.createElement('canvas');
  private readonly context: CanvasRenderingContext2D;
  private pending: {
    resolve: (value: MediaStream) => void;
    reject: (error: Error) => void;
  } | null = null;
  readonly ready = new Promise<MediaStream>((resolve, reject) => {
    this.pending = { resolve, reject };
  });
  private stream: MediaStream | null = null;
  private ended = false;
  private sequence = 0;
  private requested = false;
  private granted = false;
  private firstFrameTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private onAvailability?: (available: boolean) => void;
  private onGrantChanged?: (enabled: boolean) => void;

  constructor() {
    const token = (window as WaylandWindow).__screenInviteDesktopToken__;
    const context = this.canvas.getContext('2d');
    if (!waylandCaptureAvailable() || !token || !context || !this.canvas.captureStream) {
      throw new Error('The Wayland capture bridge is unavailable.');
    }
    this.context = context;
    this.socket = new WebSocket(`ws://${location.host}/ws/wayland-capture`, [
      'screeninvite-wayland-v1',
      token,
    ]);
    this.socket.binaryType = 'arraybuffer';
    this.firstFrameTimer = setTimeout(
      () => this.finish('No frame arrived from the Wayland portal.'),
      60_000,
    );
    this.socket.addEventListener('open', () => this.send({ t: 'capture:start' }));
    this.socket.addEventListener('message', ({ data }) => {
      if (this.ended) return;
      try {
        if (data instanceof ArrayBuffer) this.frame(data);
        else if (typeof data === 'string' && data.length < 4096) this.status(JSON.parse(data));
        else this.finish('The Wayland bridge sent an invalid frame.');
      } catch {
        this.finish('The Wayland capture could not be verified.');
      }
    });
    this.socket.addEventListener('close', () => this.finish('The Wayland capture ended.'));
  }

  bridge: OpenControlBridge = (onAvailability, onGrantChanged) => {
    this.onAvailability = onAvailability;
    this.onGrantChanged = onGrantChanged;
    return this;
  };

  private send(value: Record<string, unknown>): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      const packet = value.t === 'frame:ack' ? value : { ...value, sessionId: this.sessionId };
      this.socket.send(JSON.stringify(packet));
    }
  }

  private frame(bytes: ArrayBuffer): void {
    if (bytes.byteLength < HEADER_BYTES || bytes.byteLength > MAX_PIXELS_BYTES + HEADER_BYTES) {
      throw new Error('Invalid frame length.');
    }
    const header = new DataView(bytes, 0, HEADER_BYTES);
    const sequence = header.getUint32(0, true);
    const width = header.getUint32(4, true);
    const height = header.getUint32(8, true);
    if (
      sequence <= this.sequence ||
      !width ||
      !height ||
      width > MAX_AXIS ||
      height > MAX_AXIS ||
      bytes.byteLength !== HEADER_BYTES + width * height * 4
    )
      throw new Error('Unexpected frame.');
    if (!this.stream) {
      this.canvas.width = width;
      this.canvas.height = height;
    } else if (width !== this.canvas.width || height !== this.canvas.height) {
      throw new Error('Wayland capture dimensions changed.');
    }
    this.context.putImageData(
      new ImageData(new Uint8ClampedArray(bytes, HEADER_BYTES), width, height),
      0,
      0,
    );
    this.sequence = sequence;
    this.send({ t: 'frame:ack', sequence });

    if (!this.stream) {
      this.stream = this.canvas.captureStream(CAPTURE_FPS);
      clearTimeout(this.firstFrameTimer);
      this.send({ t: 'capture:heartbeat' });
      this.heartbeat = setInterval(() => {
        this.send({ t: 'capture:heartbeat' });
        if (this.granted) this.send({ t: 'heartbeat', guestId: this.guestId });
      }, 2_000);
      this.pending?.resolve(this.stream);
      this.pending = null;
    }
  }

  private status(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const update = message as Record<string, unknown>;
    const reason = typeof update.reason === 'string' ? update.reason.slice(0, 240) : '';
    if (update.t === 'injector:status') {
      this.reason = reason;
      this.available = update.available === true;
      if (!this.available) this.setGranted(false);
      this.onAvailability?.(this.available);
    } else if (
      update.t === 'control:status' &&
      (update.guestId === this.guestId ||
        (update.guestId === undefined && update.enabled === false))
    ) {
      if (reason) this.reason = reason;
      this.granted = this.requested && this.available && update.enabled === true;
      if (!this.granted) this.requested = false;
      this.onGrantChanged?.(this.granted);
    } else if (update.t === 'capture:error')
      this.finish(reason || 'Wayland screen sharing could not start.');
  }

  setGranted(enabled: boolean): boolean {
    const next = enabled && this.available && !this.ended && this.stream !== null;
    if (this.requested !== next) {
      this.requested = next;
      this.send({ t: 'control', guestId: this.guestId, enabled: next });
    }
    if (!next) this.granted = false;
    return this.granted;
  }

  input(event: InputEvent): void {
    if (this.granted) this.send({ t: 'input', guestId: this.guestId, ev: event });
  }

  release(): void {
    if (this.granted) this.send({ t: 'release', guestId: this.guestId });
  }

  close(): void {
    this.finish('Wayland screen sharing ended.');
  }

  private finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.firstFrameTimer);
    clearInterval(this.heartbeat);
    this.setGranted(false);
    this.send({ t: 'capture:stop' });
    this.socket.close();
    this.reason = reason;
    this.available = false;
    this.onAvailability?.(false);
    this.pending?.reject(new Error(reason));
    this.pending = null;
    for (const track of this.stream?.getTracks() ?? []) {
      track.stop();
      track.dispatchEvent(new Event('ended'));
    }
  }
}
