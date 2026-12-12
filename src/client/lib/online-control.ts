import type { InputEvent } from '../../shared/protocol.js';

type BridgeMessage =
  | { t: 'control'; enabled: boolean }
  | { t: 'input'; ev: InputEvent }
  | { t: 'release' }
  | { t: 'heartbeat' };

export interface ControlBridge {
  readonly available: boolean;
  readonly reason: string;
  setGranted(enabled: boolean): boolean;
  input(event: InputEvent): void;
  release(): void;
  close(): void;
}

export type OpenControlBridge = (
  onAvailability: (available: boolean) => void,
  onGrantChanged: (enabled: boolean) => void,
) => ControlBridge;

export class DesktopControl implements ControlBridge {
  available = false;
  reason = 'Install the ScreenInvite desktop app to grant control.';
  private granted = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private readonly socket: WebSocket | null;

  constructor(onAvailability: (available: boolean) => void) {
    const token = (window as Window & { __screenInviteDesktopToken__?: string })
      .__screenInviteDesktopToken__;
    this.socket =
      token && location.protocol === 'http:' && location.hostname === 'localhost'
        ? new WebSocket(`ws://${location.host}/ws/online-control`, [
            'screeninvite-control-v1',
            token,
          ])
        : null;
    this.socket?.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const status = JSON.parse(event.data);
        if (status.t !== 'injector:status') return;
        this.available = status.available === true;
        this.reason = typeof status.reason === 'string' ? status.reason : '';
        onAvailability(this.available);
      } catch {
        this.close();
        onAvailability(false);
      }
    });
    this.socket?.addEventListener('close', () => {
      this.available = false;
      this.reason ||= 'The desktop control service disconnected.';
      this.setGranted(false);
      onAvailability(false);
    });
  }

  setGranted(enabled: boolean): boolean {
    this.granted = enabled && this.available;
    clearInterval(this.heartbeat);
    this.send({ t: 'control', enabled: this.granted });
    if (this.granted) {
      this.heartbeat = setInterval(() => this.send({ t: 'heartbeat' }), 2_000);
    }
    return this.granted;
  }

  input(event: InputEvent): void {
    if (this.granted) this.send({ t: 'input', ev: event });
  }

  release(): void {
    this.send({ t: 'release' });
  }

  close(): void {
    this.setGranted(false);
    this.socket?.close();
  }

  private send(message: BridgeMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}
