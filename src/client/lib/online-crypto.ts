const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(encoded: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
    c.charCodeAt(0),
  );
}

export function isInviteToken(value: string | undefined): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export async function newInvitation() {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const room = base64url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))),
  );
  return {
    room,
    token,
    invite: base64url(crypto.getRandomValues(new Uint8Array(32))),
    key: base64url(crypto.getRandomValues(new Uint8Array(32))),
  };
}

/**
 * Authenticate signaling separately from the signaling server. The link's
 * key stays in its fragment. Nonces combine a per-role prefix and a serial
 * number, so a host and guest sharing one key never reuse a nonce.
 */
export class SignalCipher {
  private sent = 0;
  private received = 0;

  private constructor(
    private readonly key: CryptoKey,
    private readonly room: string,
    private readonly role: 'host' | 'guest',
  ) {}

  static async create(key: string, room: string, role: 'host' | 'guest'): Promise<SignalCipher> {
    if (!isInviteToken(key) || !isInviteToken(room)) throw new Error('Invalid invitation.');
    const imported = await crypto.subtle.importKey('raw', fromBase64url(key), 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
    return new SignalCipher(imported, room, role);
  }

  private nonce(host: boolean, sequence: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(12);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, host ? 1 : 2);
    view.setBigUint64(4, BigInt(sequence));
    return bytes;
  }

  async seal(data: unknown): Promise<string> {
    const sequence = ++this.sent;
    const iv = this.nonce(this.role === 'host', sequence);
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(this.room) },
        this.key,
        encoder.encode(JSON.stringify(data)),
      ),
    );
    const packet = new Uint8Array(iv.length + encrypted.length);
    packet.set(iv);
    packet.set(encrypted, iv.length);
    return base64url(packet);
  }

  async open(box: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{38,98304}$/.test(box)) throw new Error('Malformed signaling packet.');
    const packet = fromBase64url(box);
    const iv = packet.subarray(0, 12);
    const view = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
    const remoteRole = this.role === 'host' ? 2 : 1;
    const sequence = view.getBigUint64(4);
    if (view.getUint32(0) !== remoteRole || sequence !== BigInt(this.received + 1)) {
      throw new Error('Unexpected signaling packet.');
    }
    const clear = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(this.room) },
      this.key,
      packet.subarray(12),
    );
    this.received += 1;
    return JSON.parse(decoder.decode(clear)) as unknown;
  }
}
