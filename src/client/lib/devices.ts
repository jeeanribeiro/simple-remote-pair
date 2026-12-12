import { base64url, fromBase64url, isInviteToken, newInvitation } from './online-crypto.js';

interface Pairing {
  id: string;
  access: string;
  key: string;
}

export interface SavedDevice extends Pairing {
  name: string;
}

export interface DeviceOwner extends Pairing {
  owner: string;
}

const DEVICES_KEY = 'screeninvite-devices-v1';
const codecs = { encoder: new TextEncoder(), decoder: new TextDecoder() };

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && isInviteToken(value);
}

function pairing(value: unknown): Pairing | null {
  const item = record(value);
  if (!item || !validToken(item.id) || !validToken(item.access) || !validToken(item.key))
    return null;
  return { id: item.id, access: item.access, key: item.key };
}

export function pairingLink(origin: string, device: Pairing): string {
  return `${origin}/#/save-device/${device.id}/${device.access}/${device.key}`;
}

export function readPairingLink(value: string): Pairing | null {
  try {
    const url = new URL(value);
    if (
      url.origin !== location.origin ||
      url.pathname !== '/' ||
      url.search ||
      url.username ||
      url.password
    )
      return null;
    const [root, page, id, access, key, trailing] = url.hash.split('/');
    if (root !== '#' || page !== 'save-device' || trailing !== undefined) return null;
    return pairing({ id, access, key });
  } catch {
    return null;
  }
}

export function loadDevices(): SavedDevice[] {
  try {
    const items: unknown = JSON.parse(localStorage.getItem(DEVICES_KEY) ?? '[]');
    if (!Array.isArray(items)) return [];
    return items.slice(0, 24).flatMap((item) => {
      const device = pairing(item);
      const name = record(item)?.name;
      return device && typeof name === 'string' ? [{ ...device, name: name.slice(0, 48) }] : [];
    });
  } catch {
    return [];
  }
}

export function storeDevices(devices: SavedDevice[]): void {
  localStorage.setItem(DEVICES_KEY, JSON.stringify(devices.slice(0, 24)));
}

export async function loadOwner(origin: string, reset = false): Promise<DeviceOwner> {
  const localToken = (window as Window & { __screenInviteDesktopToken__?: string })
    .__screenInviteDesktopToken__;
  if (localToken && location.protocol === 'http:' && location.hostname === 'localhost') {
    const identity = await newInvitation();
    const response = await fetch('/local/device-profile', {
      method: 'POST',
      mode: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-ScreenInvite-Token': localToken },
      body: JSON.stringify({
        origin,
        replace: reset,
        candidate: {
          id: identity.room,
          owner: identity.token,
          access: identity.invite,
          key: identity.key,
        },
      }),
    });
    if (!response.ok) throw new Error('The desktop device profile is unavailable.');
    const value: unknown = await response.json();
    const device = pairing(value);
    const owner = record(value)?.owner;
    if (!device || !validToken(owner)) throw new Error('The desktop device profile is invalid.');
    return { ...device, owner };
  }

  const storageKey = `screeninvite-device-v1:${origin}`;
  if (!reset) {
    let value: unknown;
    try {
      value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    } catch {}
    const known = pairing(value);
    const owner = record(value)?.owner;
    if (known && validToken(owner)) return { ...known, owner };
  }
  const identity = await newInvitation();
  const device = {
    id: identity.room,
    owner: identity.token,
    access: identity.invite,
    key: identity.key,
  };
  localStorage.setItem(storageKey, JSON.stringify(device));
  return device;
}

type Role = 'owner' | 'requester';

/** Devices reuse a pairing key, so each envelope uses a fresh random IV. */
export class DeviceCipher {
  private constructor(
    private readonly key: CryptoKey,
    private readonly id: string,
  ) {}

  static async create(device: Pairing): Promise<DeviceCipher> {
    const key = await crypto.subtle.importKey('raw', fromBase64url(device.key), 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
    return new DeviceCipher(key, device.id);
  }

  private parameters(request: string, role: Role, iv: Uint8Array<ArrayBuffer>) {
    if (!validToken(request)) throw new Error('Invalid request.');
    return {
      name: 'AES-GCM',
      iv,
      additionalData: codecs.encoder.encode(`screeninvite-device-v1/${this.id}/${request}/${role}`),
    };
  }

  async seal(request: string, role: Role, payload: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        this.parameters(request, role, iv),
        this.key,
        codecs.encoder.encode(payload),
      ),
    );
    const message = new Uint8Array(iv.length + encrypted.length);
    message.set(iv);
    message.set(encrypted, iv.length);
    return base64url(message);
  }

  async open(request: string, role: Role, box: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{38,4096}$/.test(box)) throw new Error('Invalid request payload.');
    const bytes = fromBase64url(box);
    const clear = await crypto.subtle.decrypt(
      this.parameters(request, role, bytes.subarray(0, 12)),
      this.key,
      bytes.subarray(12),
    );
    return codecs.decoder.decode(clear);
  }
}

export function deviceRequestId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export function openDeviceChannel(
  origin: string,
  id: string,
  initial: Record<string, unknown>,
  onMessage: (value: Record<string, unknown>) => void,
  onClose: () => void,
): WebSocket {
  const url = new URL(`/api/devices/${id}`, origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  const authTimer = setTimeout(() => socket.close(), 8_000);
  let interval: ReturnType<typeof setInterval> | undefined;
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify(initial));
    interval = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send('{"t":"ping"}');
    }, 40_000);
  });
  socket.addEventListener('message', ({ data }) => {
    if (typeof data !== 'string' || data.length > 4608) return;
    let value: Record<string, unknown> | null;
    try {
      value = record(JSON.parse(data));
    } catch {
      return;
    }
    if (!value) return;
    clearTimeout(authTimer);
    onMessage(value);
  });
  socket.addEventListener('close', () => {
    clearTimeout(authTimer);
    clearInterval(interval);
    onClose();
  });
  return socket;
}
