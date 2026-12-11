import { type InputEvent, parseInputEvent } from '../../shared/protocol.js';
import { type ControlBridge, DesktopControl, type OpenControlBridge } from './online-control.js';
import { isInviteToken, newInvitation, SignalCipher } from './online-crypto.js';

export type ConnectionRoute = 'direct' | 'relay' | 'unknown';
type JsonObject = Record<string, unknown>;
type Signal =
  | { kind: 'offer'; attempt: number; description: RTCSessionDescriptionInit; relay?: RTCIceServer }
  | { kind: 'answer'; attempt: number; description: RTCSessionDescriptionInit }
  | { kind: 'candidate'; attempt: number; candidate: RTCIceCandidateInit }
  | { kind: 'retry'; attempt: number }
  | { kind: 'end'; message: string };

const STUN: RTCIceServer = { urls: 'stun:stun.cloudflare.com:3478' };
const CONNECTION_TIMEOUT = 8_000;
const DISCONNECT_GRACE = 3_000;
const SESSION_LIMIT = 2 * 60 * 60_000;
const MAX_ATTEMPTS = 6;

function record(value: unknown): JsonObject | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : null;
}

function parseObject(text: string, maxLength = 100_000): JsonObject | null {
  if (text.length > maxLength) return null;
  try {
    return record(JSON.parse(text));
  } catch {
    return null;
  }
}

export function signalingOrigin(raw: string): string {
  const url = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Use the HTTPS address of your ScreenInvite service.');
  }
  return url.origin;
}

export function makeRelay(
  urls: string,
  username: string,
  credential: string,
): RTCIceServer | undefined {
  if (!urls.trim() && !username && !credential) return undefined;
  const list = urls.trim().split(/[\s,]+/);
  if (
    list.length > 4 ||
    !list.every((url) => /^turns?:[^\s/?#@]+(?:\?transport=(?:udp|tcp))?$/i.test(url)) ||
    !username.trim() ||
    !credential ||
    username.length > 512 ||
    credential.length > 512
  ) {
    throw new Error('Enter valid TURN URLs, a username and a temporary password.');
  }
  return { urls: list, username, credential };
}

async function selectedRoute(pc: RTCPeerConnection): Promise<ConnectionRoute> {
  const stats = await pc.getStats();
  for (const report of stats.values()) {
    if (report.type !== 'transport' || !report.selectedCandidatePairId) continue;
    const pair = stats.get(report.selectedCandidatePairId);
    const local = pair && stats.get(pair.localCandidateId);
    const remote = pair && stats.get(pair.remoteCandidateId);
    if (!local || !remote) continue;
    return local.candidateType === 'relay' || remote.candidateType === 'relay' ? 'relay' : 'direct';
  }
  return 'unknown';
}

class RoomSocket {
  private incoming = Promise.resolve();
  private outgoing = Promise.resolve();
  private closed = false;
  private keepAlive: ReturnType<typeof setInterval> | undefined;
  private readonly ws: WebSocket;

  constructor(
    origin: string,
    room: string,
    private readonly cipher: SignalCipher,
    onMessage: (message: JsonObject) => Promise<void> | void,
    onEnd: (message: string) => void,
  ) {
    const url = new URL(`/api/rooms/${room}`, origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.ws = new WebSocket(url);
    this.ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const message = parseObject(event.data);
      if (!message) return;
      this.incoming = this.incoming
        .then(async () => {
          if (this.closed) return;
          if (message.t === 'signal') {
            const envelope = record(message.data);
            if (typeof envelope?.box !== 'string') throw new Error('Invalid signal.');
            const signal = record(await this.cipher.open(envelope.box));
            if (!signal || this.closed) return;
            await onMessage({ t: 'signal', data: signal });
          } else {
            await onMessage(message);
          }
        })
        .catch(() => {
          this.close();
          onEnd('The connection could not be verified. Ask for a fresh invite.');
        });
    });
    this.ws.addEventListener('close', () => {
      clearInterval(this.keepAlive);
      if (!this.closed) onEnd('The session connection closed. Ask for a fresh invite.');
      this.closed = true;
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close();
        reject(new Error('The signaling service did not respond.'));
      }, 8_000);
      this.ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          this.keepAlive = setInterval(() => this.send({ t: 'ping' }), 40_000);
          resolve();
        },
        { once: true },
      );
      this.ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          reject(new Error('Could not reach the signaling service.'));
        },
        { once: true },
      );
    });
  }

  send(message: JsonObject): void {
    if (this.ws.readyState === WebSocket.OPEN && !this.closed)
      this.ws.send(JSON.stringify(message));
  }

  signal(signal: Signal): Promise<void> {
    const sent = this.outgoing.then(async () => {
      if (this.closed) return;
      this.send({ t: 'signal', data: { box: await this.cipher.seal(signal) } });
    });
    this.outgoing = sent.catch(() => this.close());
    return this.outgoing;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
    this.ws.close(1000);
  }
}

interface SessionCallbacks {
  onStatus: (message: string) => void;
  onControl: (enabled: boolean) => void;
  onRoute: (route: ConnectionRoute) => void;
  onEnd: (message: string) => void;
}

class PeerTransport {
  pc: RTCPeerConnection | null = null;
  channel: RTCDataChannel | null = null;
  attempt = 0;
  private candidates: RTCIceCandidateInit[] = [];

  constructor(private readonly socket: RoomSocket) {}

  create(attempt: number, relay: RTCIceServer | undefined): RTCPeerConnection {
    this.close();
    this.attempt = attempt;
    const pc = new RTCPeerConnection({
      iceServers: relay ? [relay] : [STUN],
      iceTransportPolicy: relay ? 'relay' : 'all',
    });
    this.pc = pc;
    pc.onicecandidate = (event) => {
      if (this.pc !== pc || !event.candidate) return;
      void this.socket.signal({ kind: 'candidate', attempt, candidate: event.candidate.toJSON() });
    };
    return pc;
  }

  async candidate(data: JsonObject): Promise<void> {
    if (data.attempt !== this.attempt || !this.pc || !record(data.candidate)) return;
    const candidate = data.candidate as RTCIceCandidateInit;
    if (this.pc.remoteDescription) {
      await this.pc.addIceCandidate(candidate).catch(() => {});
    } else if (this.candidates.length < 64) this.candidates.push(candidate);
  }

  async description(description: RTCSessionDescriptionInit): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    await pc.setRemoteDescription(description);
    for (const candidate of this.candidates) await pc.addIceCandidate(candidate).catch(() => {});
    this.candidates = [];
  }

  send(data: JsonObject, priority = false): void {
    if (this.channel?.readyState !== 'open') return;
    if (priority || this.channel.bufferedAmount < 65_536) this.channel.send(JSON.stringify(data));
  }

  close(): void {
    this.channel?.close();
    this.channel = null;
    this.pc?.close();
    this.pc = null;
    this.candidates = [];
  }
}

function getDescription(
  value: unknown,
  type: 'offer' | 'answer',
): RTCSessionDescriptionInit | null {
  const description = record(value);
  return description?.type === type && typeof description.sdp === 'string'
    ? { type, sdp: description.sdp }
    : null;
}

function relayFromSignal(data: unknown): RTCIceServer | undefined {
  if (data === undefined) return undefined;
  const relay = record(data);
  if (
    !relay ||
    !Array.isArray(relay.urls) ||
    !relay.urls.every((value) => typeof value === 'string') ||
    typeof relay.username !== 'string' ||
    typeof relay.credential !== 'string'
  ) {
    throw new Error('Invalid relay settings.');
  }
  return makeRelay(relay.urls.join(' '), relay.username, relay.credential);
}

interface GuestOptions extends SessionCallbacks {
  room: string;
  invite: string;
  key: string;
  name: string;
  onStream: (stream: MediaStream) => void;
}

export class GuestSession {
  private readonly socket: RoomSocket;
  private readonly transport: PeerTransport;
  private ended = false;
  private control = false;

  private constructor(
    private readonly options: GuestOptions,
    cipher: SignalCipher,
  ) {
    this.socket = new RoomSocket(
      location.origin,
      options.room,
      cipher,
      (m) => this.message(m),
      (message) => this.end(message),
    );
    this.transport = new PeerTransport(this.socket);
  }

  static async connect(options: GuestOptions): Promise<GuestSession> {
    if (!isInviteToken(options.invite)) throw new Error('This invite is invalid.');
    const cipher = await SignalCipher.create(options.key, options.room, 'guest');
    const session = new GuestSession(options, cipher);
    try {
      await session.socket.open();
      session.socket.send({ t: 'join', name: options.name, invite: options.invite });
      return session;
    } catch {
      session.close();
      throw new Error(
        'Could not open the session. Check your connection or ask for a fresh invite.',
      );
    }
  }

  get connection(): RTCPeerConnection | null {
    return this.transport.pc;
  }

  sendInput(event: InputEvent): void {
    if (this.control)
      this.transport.send(
        { t: 'input', ev: event },
        event.k === 'up' || (event.k === 'key' && !event.down),
      );
  }

  releaseInput(): void {
    this.transport.send({ t: 'release' }, true);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.releaseInput();
    this.setControl(false);
    this.transport.close();
    this.socket.close();
  }

  private end(message: string): void {
    if (this.ended) return;
    this.close();
    this.options.onEnd(message);
  }

  private setControl(enabled: boolean): void {
    if (this.control === enabled) return;
    this.control = enabled;
    this.options.onControl(enabled);
  }

  private async message(message: JsonObject): Promise<void> {
    if (message.t === 'waiting') this.options.onStatus('Waiting for the host to let you in…');
    if (message.t === 'admitted') this.options.onStatus('Connecting to the host…');
    if (message.t === 'peer-left') this.end('The host ended the session.');
    if (message.t === 'error') this.end(String(message.message ?? 'Could not join the session.'));
    if (message.t !== 'signal') return;
    const data = record(message.data);
    if (!data) return;
    if (data.kind === 'candidate') await this.transport.candidate(data);
    if (data.kind === 'end') this.end(String(data.message ?? 'The host ended the session.'));
    if (data.kind !== 'offer' || !Number.isInteger(data.attempt)) return;
    const attempt = data.attempt as number;
    const description = getDescription(data.description, 'offer');
    if (!description || attempt <= this.transport.attempt || attempt > MAX_ATTEMPTS) return;
    this.setControl(false);
    const relay = relayFromSignal(data.relay);
    const pc = this.transport.create(attempt, relay);
    this.options.onRoute('unknown');
    this.options.onStatus(
      relay ? 'Connecting through the host’s relay…' : 'Trying a direct connection…',
    );
    pc.ontrack = ({ streams }) => {
      if (this.transport.pc === pc && streams[0]) this.options.onStream(streams[0]);
    };
    pc.onconnectionstatechange = () => {
      if (this.transport.pc !== pc) return;
      if (pc.connectionState === 'connected') {
        this.options.onStatus('Connected');
        void selectedRoute(pc)
          .then((route) => {
            if (this.transport.pc === pc) this.options.onRoute(route);
          })
          .catch(() => {});
      } else {
        this.setControl(false);
        if (pc.connectionState === 'failed') void this.socket.signal({ kind: 'retry', attempt });
      }
    };
    pc.ondatachannel = ({ channel }) => {
      if (channel.label !== 'screeninvite-control' || this.transport.channel) {
        channel.close();
        return;
      }
      this.transport.channel = channel;
      channel.onclose = () => {
        if (this.transport.pc === pc) this.setControl(false);
      };
      channel.onmessage = ({ data: frame }) => {
        if (typeof frame !== 'string' || this.transport.pc !== pc) return;
        const update = parseObject(frame, 256);
        if (update?.t === 'control') this.setControl(update.enabled === true);
      };
    };
    await this.transport.description(description);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await this.socket.signal({ kind: 'answer', attempt, description: answer });
  }
}

interface HostOptions extends SessionCallbacks {
  origin: string;
  stream: MediaStream;
  relay?: RTCIceServer;
  controlBridge?: OpenControlBridge;
  onInvitation: (url: string) => void;
  onGuest: (name: string) => void;
  onControlAvailable: (available: boolean, reason?: string) => void;
}

export class HostSession {
  private readonly socket: RoomSocket;
  private readonly transport: PeerTransport;
  private readonly bridge: ControlBridge;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  private admitted = false;
  private approved = false;
  private relayAttempt = false;
  private hasConnected = false;
  private control = false;

  private constructor(
    private readonly options: HostOptions,
    private readonly invitation: Awaited<ReturnType<typeof newInvitation>>,
    cipher: SignalCipher,
  ) {
    this.socket = new RoomSocket(
      options.origin,
      invitation.room,
      cipher,
      (m) => this.message(m),
      (message) => this.end(message),
    );
    this.transport = new PeerTransport(this.socket);
    const onAvailability = (available: boolean): void => {
      if (!available) this.grant(false);
      this.refreshAvailability();
    };
    this.bridge = options.controlBridge
      ? options.controlBridge(onAvailability, (enabled) => {
          this.broadcastGrant(enabled && this.isControlAvailable());
          this.refreshAvailability();
        })
      : new DesktopControl(onAvailability);
    this.deadline = setTimeout(
      () => this.end('The two-hour session limit was reached.'),
      SESSION_LIMIT,
    );
    for (const track of options.stream.getVideoTracks()) {
      track.addEventListener('ended', () => this.end('Screen sharing ended.'), { once: true });
    }
  }

  static async connect(options: HostOptions): Promise<HostSession> {
    const invitation = await newInvitation();
    const cipher = await SignalCipher.create(invitation.key, invitation.room, 'host');
    if (!options.stream.getVideoTracks().some((track) => track.readyState === 'live')) {
      throw new Error('Screen sharing ended before the session started.');
    }
    const session = new HostSession(options, invitation, cipher);
    try {
      await session.socket.open();
      session.socket.send({ t: 'host', token: invitation.token, invite: invitation.invite });
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  accept(): void {
    if (this.ended || this.admitted) return;
    this.approved = true;
    this.socket.send({ t: 'accept' });
  }

  reject(): void {
    this.socket.send({ t: 'reject' });
    this.end('Invitation declined. Start a new session to make another invite.');
  }

  grant(enabled: boolean): void {
    const next = this.bridge.setGranted(enabled && this.isControlAvailable());
    this.broadcastGrant(next);
  }

  private broadcastGrant(next: boolean): void {
    this.control = next;
    this.transport.send({ t: 'control', enabled: next }, true);
    this.options.onControl(next);
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    this.grant(false);
    this.transport.close();
    this.socket.close();
    this.bridge.close();
    for (const track of this.options.stream.getTracks()) track.stop();
  }

  private end(message: string): void {
    if (this.ended) return;
    this.close();
    this.options.onEnd(message);
  }

  private isControlAvailable(): boolean {
    return (
      !this.ended &&
      this.bridge.available &&
      this.transport.channel?.readyState === 'open' &&
      this.transport.pc?.connectionState === 'connected'
    );
  }

  private refreshAvailability(): void {
    this.options.onControlAvailable(this.isControlAvailable(), this.bridge.reason);
  }

  private async message(message: JsonObject): Promise<void> {
    if (message.t === 'ready') {
      const { room, invite, key } = this.invitation;
      this.options.onInvitation(`${this.options.origin}/#/invite/${room}/${invite}/${key}`);
      this.options.onStatus('Waiting for a guest.');
    }
    if (message.t === 'join-request') this.options.onGuest(String(message.name ?? 'Guest'));
    if (message.t === 'admitted' && !this.admitted) {
      if (!this.approved) {
        this.end('The service admitted a guest without your approval.');
        return;
      }
      this.admitted = true;
      await this.begin(false);
    }
    if (message.t === 'peer-left') this.end('The guest left the session.');
    if (message.t === 'error')
      this.end(String(message.message ?? 'The session could not be started.'));
    if (message.t !== 'signal' || !this.admitted) return;
    const data = record(message.data);
    if (!data || data.attempt !== this.transport.attempt) return;
    if (data.kind === 'candidate') await this.transport.candidate(data);
    if (data.kind === 'answer' && this.transport.pc?.signalingState === 'have-local-offer') {
      const description = getDescription(data.description, 'answer');
      if (description) await this.transport.description(description);
    }
    if (data.kind === 'retry' && this.transport.pc?.connectionState !== 'connected') {
      await this.retry(this.transport.attempt);
    }
  }

  private async begin(useRelay: boolean): Promise<void> {
    clearTimeout(this.timer);
    this.grant(false);
    this.relayAttempt = useRelay;
    this.hasConnected = false;
    const attempt = this.transport.attempt + 1;
    const relay = useRelay ? this.options.relay : undefined;
    const pc = this.transport.create(attempt, relay);
    this.refreshAvailability();
    this.options.onRoute('unknown');
    this.options.onStatus(
      useRelay ? 'Trying the configured relay…' : 'Trying a direct connection…',
    );
    for (const track of this.options.stream.getTracks()) pc.addTrack(track, this.options.stream);
    const channel = pc.createDataChannel('screeninvite-control');
    this.transport.channel = channel;
    channel.onopen = () => this.refreshAvailability();
    channel.onclose = () => {
      if (this.transport.pc !== pc) return;
      this.grant(false);
      this.refreshAvailability();
    };
    channel.onmessage = ({ data }) => {
      if (!this.control || !this.isControlAvailable() || typeof data !== 'string') return;
      const frame = parseObject(data, 1024);
      if (frame?.t === 'release') this.bridge.release();
      if (frame?.t === 'input') {
        const event = parseInputEvent(frame.ev);
        if (event) this.bridge.input(event);
      }
    };
    pc.onconnectionstatechange = () => this.connectionChanged(pc, attempt);
    const offer = await pc.createOffer();
    let offerSent = false;
    const pending: RTCIceCandidateInit[] = [];
    pc.onicecandidate = (event) => {
      if (this.transport.pc !== pc || !event.candidate) return;
      const candidate = event.candidate.toJSON();
      if (offerSent) void this.socket.signal({ kind: 'candidate', attempt, candidate });
      else pending.push(candidate);
    };
    await pc.setLocalDescription(offer);
    if (this.ended || this.transport.pc !== pc) return;
    await this.socket.signal({
      kind: 'offer',
      attempt,
      description: offer,
      ...(relay ? { relay } : {}),
    });
    if (this.ended || this.transport.pc !== pc) return;
    offerSent = true;
    for (const candidate of pending)
      void this.socket.signal({ kind: 'candidate', attempt, candidate });
    if (pc.connectionState !== 'connected') this.scheduleRetry(attempt, CONNECTION_TIMEOUT);
  }

  private connectionChanged(pc: RTCPeerConnection, attempt: number): void {
    if (this.transport.pc !== pc || this.ended) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(this.timer);
      this.hasConnected = true;
      this.options.onStatus('Connected');
      void selectedRoute(pc)
        .then((route) => {
          if (this.transport.pc === pc) this.options.onRoute(route);
        })
        .catch(() => {});
    } else {
      this.grant(false);
      if (pc.connectionState === 'failed') this.scheduleRetry(attempt, 0);
      if (pc.connectionState === 'disconnected') {
        this.options.onStatus('Connection interrupted. Control is paused.');
        this.scheduleRetry(attempt, DISCONNECT_GRACE);
      }
    }
    this.refreshAvailability();
  }

  private scheduleRetry(attempt: number, wait: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.retry(attempt).catch(() => this.end('Could not recover the connection.'));
    }, wait);
  }

  private async retry(attempt: number): Promise<void> {
    if (
      this.ended ||
      attempt !== this.transport.attempt ||
      this.transport.pc?.connectionState === 'connected'
    )
      return;
    if (attempt < MAX_ATTEMPTS) {
      if (this.hasConnected) {
        await this.begin(false);
        return;
      }
      if (!this.relayAttempt && this.options.relay) {
        await this.begin(true);
        return;
      }
    }
    this.grant(false);
    const message = this.relayAttempt
      ? 'The configured relay was unreachable. Try a private VPN or check the relay.'
      : 'A direct connection was unavailable. Try the same network, a private VPN, or a configured relay.';
    await this.socket.signal({ kind: 'end', message });
    this.end(message);
  }
}
