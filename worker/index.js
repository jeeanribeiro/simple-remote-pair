import { DurableObject } from 'cloudflare:workers';
import { deviceFromPath } from './devices.js';
import {
  allowWebSocketOrigin,
  digestToken,
  MAX_FRAME_LENGTH,
  readMessage,
  roomFromPath,
  sameDigest,
} from './protocol.js';

export { DeviceInbox } from './devices.js';

const AUTH_TIMEOUT = 10_000;
const INVITE_TIMEOUT = 5 * 60_000;
const APPROVAL_TIMEOUT = 60_000;
const SESSION_TIMEOUT = 2 * 60 * 60_000;
const SOCKET_LIMIT = 4;
const RATE_WINDOW = 10_000;
const FRAME_LIMIT = 128;
const BYTE_LIMIT = 1024 * 1024;
const INVITE_ERROR = 'This invitation is unavailable or has expired.';
const ROOM_KEY = 'room';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const roomId = roomFromPath(url.pathname);
    const deviceId = deviceFromPath(url.pathname);
    if (roomId || deviceId) {
      if (
        request.method !== 'GET' ||
        request.headers.get('Upgrade')?.toLowerCase() !== 'websocket'
      ) {
        return response('Expected a WebSocket upgrade.', 426);
      }
      if (!allowWebSocketOrigin(request.headers.get('Origin'), url.origin)) {
        return response('Origin refused.', 403);
      }
      if (deviceId) return env.DEVICES.getByName(deviceId).fetch(request);
      return env.ROOMS.getByName(roomId).fetch(request);
    }
    if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
      return response('Not found.', 404);
    }

    const asset = await env.ASSETS.fetch(request);
    if (!asset.headers.get('Content-Type')?.startsWith('text/html')) return asset;
    const html = new Response(asset.body, asset);
    const socketOrigin = `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`;
    html.headers.set('Referrer-Policy', 'no-referrer');
    html.headers.set('X-Content-Type-Options', 'nosniff');
    html.headers.set(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        `connect-src 'self' ${socketOrigin}`,
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
      ].join('; '),
    );
    return html;
  },
};

/** Stores only room lifetime and an invitation digest. Signaling is opaque. */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.room = null;
    this.ctx.setWebSocketAutoResponse(
      new globalThis.WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'),
    );
    void this.ctx.blockConcurrencyWhile(async () => {
      this.room = (await this.ctx.storage.get(ROOM_KEY)) ?? null;
    });
  }

  activeSockets() {
    return this.ctx.getWebSockets().filter((socket) => {
      const attachment = socket.deserializeAttachment();
      return attachment && attachment.role !== 'closed';
    });
  }

  peer(role) {
    return this.activeSockets().find((socket) => socket.deserializeAttachment().role === role);
  }

  async fetch(request) {
    const roomId = roomFromPath(new URL(request.url).pathname);
    if (!roomId) return response('Not found.', 404);
    if (this.room?.closed || this.room?.inviteUsed) return response(INVITE_ERROR, 410);
    if (this.activeSockets().length >= SOCKET_LIMIT) return response('Room is busy.', 429);

    // Establish a short authentication deadline before accepting the
    // upgrade. The Durable Object can hibernate with the sockets attached.
    const now = Date.now();
    const [client, server] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      role: 'auth',
      roomId,
      deadline: now + AUTH_TIMEOUT,
      windowStart: now,
      frames: 0,
      bytes: 0,
    });
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, raw) {
    const attachment = socket.deserializeAttachment();
    if (!attachment || attachment.role === 'closed') return;

    if (attachment.deadline !== null && attachment.deadline <= Date.now()) {
      await this.drop(socket, 'The request has expired.');
      return;
    }
    if (this.room && !this.room.closed && this.room.expiresAt <= Date.now()) {
      await this.endRoom();
      return;
    }
    if (
      typeof raw !== 'string' ||
      raw.length > MAX_FRAME_LENGTH ||
      !takeFrame(socket, attachment, raw.length)
    ) {
      await this.drop(socket, 'Signaling limit exceeded.');
      return;
    }

    const message = readMessage(raw);
    if (!message) {
      await this.drop(socket, 'Invalid signaling message.');
      return;
    }

    if (attachment.role === 'auth') {
      await this.authenticate(socket, attachment, message);
      return;
    }
    if (this.room?.closed) return;

    if (attachment.role === 'host' && message.t === 'reject') {
      const waiting = this.peer('waiting');
      if (waiting) {
        send(waiting, { t: 'error', message: 'The host declined the invitation.' });
        await this.endRoom();
      }
      return;
    }
    if (attachment.role === 'host' && message.t === 'accept') {
      const waiting = this.peer('waiting');
      if (!waiting) return;
      const guest = waiting.deserializeAttachment();
      if (guest.deadline <= Date.now()) {
        await this.endRoom();
        return;
      }
      waiting.serializeAttachment({ ...guest, role: 'guest', deadline: null });
      send(waiting, { t: 'admitted' });
      send(socket, { t: 'admitted' });
      return;
    }
    if (message.t === 'signal') {
      const other = attachment.role === 'host' ? this.peer('guest') : this.peer('host');
      if (attachment.role !== 'waiting' && other) send(other, message);
      return;
    }
    await this.drop(socket, 'Unexpected signaling message.');
  }

  async authenticate(socket, attachment, message) {
    if (message.t === 'host') {
      const [claimedRoom, inviteDigest] = await Promise.all([
        digestToken(message.token),
        digestToken(message.invite),
      ]);
      const now = Date.now();
      const fresh = socket.deserializeAttachment();
      if (
        fresh?.role !== 'auth' ||
        fresh.deadline <= now ||
        this.room ||
        !sameDigest(claimedRoom, attachment.roomId)
      ) {
        await this.drop(socket, INVITE_ERROR);
        return;
      }

      const room = {
        inviteDigest,
        inviteUsed: false,
        inviteExpiresAt: now + INVITE_TIMEOUT,
        expiresAt: now + SESSION_TIMEOUT,
        closed: false,
      };
      this.room = room;
      socket.serializeAttachment({ ...fresh, role: 'host', deadline: null });
      await this.ctx.storage.put(ROOM_KEY, room);
      send(socket, { t: 'ready' });
      await this.schedule();
      return;
    }

    if (message.t === 'join') {
      const inviteDigest = await digestToken(message.invite);
      const now = Date.now();
      const room = this.room;
      const fresh = socket.deserializeAttachment();
      const host = this.peer('host');
      if (
        fresh?.role !== 'auth' ||
        fresh.deadline <= now ||
        !room ||
        room.closed ||
        room.inviteUsed ||
        room.inviteExpiresAt <= now ||
        !host ||
        !sameDigest(inviteDigest, room.inviteDigest)
      ) {
        await this.drop(socket, INVITE_ERROR);
        return;
      }

      // Consume first, then wait for host consent. A replay cannot take
      // the remaining place or reuse the invitation after a disconnect.
      const consumed = { ...room, inviteUsed: true };
      this.room = consumed;
      socket.serializeAttachment({
        ...fresh,
        role: 'waiting',
        deadline: now + APPROVAL_TIMEOUT,
      });
      await this.ctx.storage.put(ROOM_KEY, consumed);
      send(socket, { t: 'waiting' });
      send(host, { t: 'join-request', name: message.name });
      await this.schedule();
      return;
    }

    await this.drop(socket, INVITE_ERROR);
  }

  async drop(socket, message) {
    send(socket, { t: 'error', message });
    const role = socket.deserializeAttachment()?.role;
    close(socket, 1008, message);
    if (role && role !== 'auth' && role !== 'closed') await this.endRoom();
  }

  async webSocketClose(socket) {
    const role = socket.deserializeAttachment()?.role;
    close(socket, 1000, 'Closed.');
    if (role && role !== 'auth' && role !== 'closed') await this.endRoom();
  }

  async webSocketError(socket) {
    await this.webSocketClose(socket);
  }

  async endRoom() {
    if (!this.room || this.room.closed) return;
    // End locally before any asynchronous work. A concurrent message
    // cannot reach a peer once the room is marked closed.
    this.room = { expiresAt: this.room.expiresAt, closed: true };
    for (const socket of this.activeSockets()) {
      if (socket.deserializeAttachment().role !== 'auth') send(socket, { t: 'peer-left' });
      close(socket, 1000, 'Room ended.');
    }
    await this.ctx.storage.put(ROOM_KEY, this.room);
    await this.schedule();
  }

  async alarm() {
    const now = Date.now();
    for (const socket of this.activeSockets()) {
      const { role, deadline } = socket.deserializeAttachment();
      if (role === 'closed' || deadline === null || deadline > now) continue;
      if (role === 'waiting') await this.endRoom();
      else await this.drop(socket, 'Authentication timed out.');
    }
    if (this.room) {
      if (
        !this.room.closed &&
        (this.room.expiresAt <= now || (!this.room.inviteUsed && this.room.inviteExpiresAt <= now))
      ) {
        await this.endRoom();
      }
      if (this.room.closed && this.room.expiresAt <= now) {
        // The tombstone lives as long as the original room and is then
        // removed. A client cannot reopen it without the host token.
        this.room = null;
        await this.ctx.storage.deleteAll();
      }
    }
    await this.schedule();
  }

  async schedule() {
    const active = this.ctx.storage;
    const current = await active.getAlarm();
    const next =
      this.room && !this.room.closed && !this.room.inviteUsed
        ? this.room.inviteExpiresAt
        : (this.room?.expiresAt ?? Infinity);
    const deadlines = this.activeSockets().map(
      (socket) => socket.deserializeAttachment()?.deadline ?? Infinity,
    );
    const nextAlarm = Math.min(next, ...deadlines);
    if (Number.isFinite(nextAlarm) && current !== nextAlarm) await active.setAlarm(nextAlarm);
  }
}

function response(text, status) {
  return new Response(text, { status, headers: { 'Cache-Control': 'no-store' } });
}

function send(socket, payload) {
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    // A close/error event owns disconnect cleanup.
  }
}

function close(socket, code, reason) {
  try {
    const attachment = socket.deserializeAttachment();
    if (attachment?.role !== 'closed')
      socket.serializeAttachment({ ...attachment, role: 'closed' });
    socket.close(code, reason);
  } catch {
    // The peer may have already disconnected.
  }
}

function takeFrame(socket, attachment, size) {
  const now = Date.now();
  if (now - attachment.windowStart >= RATE_WINDOW) {
    attachment.windowStart = now;
    attachment.frames = 0;
    attachment.bytes = 0;
  }
  attachment.frames += 1;
  attachment.bytes += size;
  if (attachment.frames > FRAME_LIMIT || attachment.bytes > BYTE_LIMIT) return false;
  socket.serializeAttachment(attachment);
  return true;
}
