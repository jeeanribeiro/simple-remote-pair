const ROOM_PATH = /^\/api\/rooms\/([A-Za-z0-9_-]{24,64})$/;
const OUTSIDE_BASE64URL = /[^A-Za-z0-9_-]/;
export const MAX_BOX_LENGTH = 96 * 1024;
export const MAX_FRAME_LENGTH = MAX_BOX_LENGTH + 256;

export function roomFromPath(pathname) {
  return ROOM_PATH.exec(pathname)?.[1] ?? null;
}

export function allowWebSocketOrigin(origin, roomOrigin) {
  if (!origin || origin === 'null') return false;
  if (origin === roomOrigin) return true;
  try {
    const url = new URL(origin);
    return (
      origin === url.origin &&
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

/** A public room ID proves possession of the original host token. */
export async function digestToken(token) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export function sameDigest(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export function readMessage(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_FRAME_LENGTH) return null;
  try {
    const u = JSON.parse(raw);
    if (!u || typeof u !== 'object' || Array.isArray(u)) return null;
    switch (u.t) {
      case 'host':
        if (!isToken(u.token) || !isToken(u.invite) || u.token === u.invite) return null;
        return { t: 'host', token: u.token, invite: u.invite };
      case 'join':
        if (!isToken(u.invite) || typeof u.name !== 'string' || u.name.length > 120) return null;
        return { t: 'join', invite: u.invite, name: guestName(u.name) };
      case 'accept':
      case 'reject':
        return { t: u.t };
      case 'signal': {
        const box = u.data?.box;
        if (
          typeof box !== 'string' ||
          box.length === 0 ||
          box.length > MAX_BOX_LENGTH ||
          OUTSIDE_BASE64URL.test(box)
        ) {
          return null;
        }
        return { t: 'signal', data: { box } };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function isToken(value) {
  return (
    typeof value === 'string' &&
    value.length >= 32 &&
    value.length <= 128 &&
    !OUTSIDE_BASE64URL.test(value)
  );
}

function guestName(value) {
  return (
    value
      .replace(/[\p{Cc}\p{Cf}]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24) || 'Guest'
  );
}
