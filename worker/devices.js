import { DurableObject } from 'cloudflare:workers';
import { digestToken, sameDigest } from './protocol.js';

const token = /^[A-Za-z0-9_-]{43}$/;
const box = /^[A-Za-z0-9_-]{38,4096}$/;
const OPEN_WINDOW = 30 * 60_000;
const REQUEST_WINDOW = 2 * 60_000;
const AUTH_WINDOW = 8_000;

export function deviceFromPath(path) {
  return /^\/api\/devices\/([A-Za-z0-9_-]{43})$/.exec(path)?.[1];
}

function send(socket, message) {
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // The socket may already have closed.
  }
}

function close(socket) {
  try {
    socket.serializeAttachment(null);
    socket.close(1000, 'Device request closed.');
  } catch {
    // The socket may already have closed.
  }
}

function read(raw) {
  if (typeof raw !== 'string' || raw.length > 4608) return null;
  try {
    const frame = JSON.parse(raw);
    return frame && typeof frame === 'object' && !Array.isArray(frame) ? frame : null;
  } catch {
    return null;
  }
}

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

/** An attended rendezvous with no persistent device directory. */
export class DeviceInbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(
      new globalThis.WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'),
    );
  }

  sockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.deserializeAttachment());
  }

  peer(role) {
    return this.sockets().find((socket) => {
      const state = socket.deserializeAttachment();
      return state.role === role && state.deadline > Date.now();
    });
  }

  async fetch(request) {
    const id = deviceFromPath(new URL(request.url).pathname);
    if (!id || this.sockets().length >= 4)
      return new Response('Device unavailable.', { status: 429 });
    const [client, server] = Object.values(new globalThis.WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: 'auth', id, deadline: Date.now() + AUTH_WINDOW });
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, raw) {
    const state = socket.deserializeAttachment();
    if (!state) return;
    const frame = state.deadline > Date.now() && read(raw);
    if (!frame) return this.depart(socket);
    if (state.role === 'auth') {
      await this.authenticate(socket, state, frame);
      return;
    }
    const pending = this.peer('pending');
    const next = pending?.deserializeAttachment();
    if (
      state.role === 'owner' &&
      matches(token, frame.request) &&
      (frame.t === 'reject' || (frame.t === 'invitation' && matches(box, frame.box)))
    ) {
      if (!pending || next.request !== frame.request) {
        send(socket, { t: 'cancelled', request: frame.request });
        return;
      }
      send(pending, frame.t === 'reject' ? { t: 'declined' } : { t: 'invitation', box: frame.box });
      close(pending);
      send(socket, { t: 'delivered', request: frame.request });
      await this.schedule();
      return;
    }
    await this.depart(socket);
  }

  async authenticate(socket, state, frame) {
    if (frame.t === 'available' && matches(token, frame.owner) && matches(token, frame.access)) {
      const [id, digest] = await Promise.all([digestToken(frame.owner), digestToken(frame.access)]);
      if (this.authenticating(socket) && sameDigest(id, state.id) && !this.peer('owner')) {
        socket.serializeAttachment({ role: 'owner', digest, deadline: Date.now() + OPEN_WINDOW });
        send(socket, { t: 'ready' });
        await this.schedule();
        return;
      }
    } else if (
      frame.t === 'request' &&
      matches(token, frame.access) &&
      matches(token, frame.request) &&
      matches(box, frame.box)
    ) {
      const digest = await digestToken(frame.access);
      const owner = this.peer('owner');
      if (
        this.authenticating(socket) &&
        owner &&
        sameDigest(digest, owner.deserializeAttachment().digest)
      ) {
        if (!this.peer('pending')) {
          socket.serializeAttachment({
            role: 'pending',
            request: frame.request,
            deadline: Date.now() + REQUEST_WINDOW,
          });
          send(socket, { t: 'waiting' });
          send(owner, { t: 'request', request: frame.request, box: frame.box });
          await this.schedule();
          return;
        }
        send(socket, { t: 'busy' });
        close(socket);
        await this.schedule();
        return;
      }
    }
    send(socket, { t: 'unavailable' });
    close(socket);
    await this.schedule();
  }

  authenticating(socket) {
    const current = socket.deserializeAttachment();
    return current?.role === 'auth' && current.deadline > Date.now();
  }

  async depart(socket) {
    const state = socket.deserializeAttachment();
    if (!state) return;
    close(socket);
    if (state.role === 'owner') {
      const pending = this.peer('pending');
      if (pending) {
        send(pending, { t: 'unavailable' });
        close(pending);
      }
    } else if (state.role === 'pending') {
      const owner = this.peer('owner');
      if (owner) send(owner, { t: 'cancelled', request: state.request });
    }
    await this.schedule();
  }

  async alarm() {
    for (const socket of this.sockets()) {
      const state = socket.deserializeAttachment();
      if (state && state.deadline <= Date.now()) await this.depart(socket);
    }
  }

  async schedule() {
    const earliest = Math.min(
      ...this.sockets().map((socket) => socket.deserializeAttachment().deadline),
    );
    if (Number.isFinite(earliest)) await this.ctx.storage.setAlarm(earliest);
    else await this.ctx.storage.deleteAlarm();
  }

  webSocketClose(socket) {
    return this.depart(socket);
  }

  webSocketError(socket) {
    return this.depart(socket);
  }
}
