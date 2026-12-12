import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { afterEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { digestToken } from './protocol.js';

// Build the client, start Wrangler locally, then run:
// node worker/smoke.mjs http://127.0.0.1:8787
const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8787');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname));
const clients = new Set();
const randomToken = () => randomBytes(32).toString('base64url');

async function room() {
  const token = randomToken();
  return { token, invite: randomToken(), id: await digestToken(token) };
}

function connect(id, origin = base.origin) {
  const endpoint = new URL(`/api/rooms/${id}`, base);
  endpoint.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(endpoint, { origin });
  clients.add(socket);
  const events = new EventEmitter();
  const pending = [];
  const opened = once(socket, 'open', { signal: AbortSignal.timeout(5_000) });
  socket.on('error', () => {});
  socket.on('message', (payload) => {
    pending.push(JSON.parse(payload.toString()));
    events.emit('message');
  });
  return {
    opened,
    send: (payload) => socket.send(JSON.stringify(payload)),
    close: () => socket.close(),
    async expectQuiet() {
      await wait(150);
      assert.deepEqual(pending, []);
    },
    async next() {
      if (pending.length === 0) {
        await once(events, 'message', { signal: AbortSignal.timeout(5_000) });
      }
      return pending.shift();
    },
  };
}

afterEach(() => {
  for (const client of clients) client.terminate();
  clients.clear();
});

async function start(details) {
  // Desktop WebView origin is distinct from the Worker origin.
  const host = connect(details.id, 'http://localhost:43183');
  await host.opened;
  host.send({ t: 'host', token: details.token, invite: details.invite });
  assert.deepEqual(await host.next(), { t: 'ready' });
  return host;
}

test('rejects an unrelated origin and anyone lacking the host or guest token', async () => {
  const draft = await room();
  await assert.rejects(connect(draft.id, 'https://unrelated.invalid').opened, /403/);

  const impostor = connect(draft.id);
  await impostor.opened;
  impostor.send({ t: 'host', token: randomToken(), invite: draft.invite });
  assert.equal((await impostor.next()).t, 'error');

  await start(draft);
  const wrongGuest = connect(draft.id);
  await wrongGuest.opened;
  wrongGuest.send({ t: 'join', name: 'Guest', invite: randomToken() });
  assert.equal((await wrongGuest.next()).t, 'error');
});

test('only admitted peers can signal and the invitation is single-use', async () => {
  const draft = await room();
  const host = await start(draft);
  const guest = connect(draft.id);
  await guest.opened;
  guest.send({ t: 'join', name: '  Test   guest ', invite: draft.invite });
  assert.deepEqual(await guest.next(), { t: 'waiting' });
  assert.deepEqual(await host.next(), { t: 'join-request', name: 'Test guest' });
  await assert.rejects(connect(draft.id).opened, /410/);

  guest.send({ t: 'signal', data: { box: 'beforeApproval' } });
  await host.expectQuiet();
  host.send({ t: 'accept' });
  assert.deepEqual(await host.next(), { t: 'admitted' });
  assert.deepEqual(await guest.next(), { t: 'admitted' });

  host.send({ t: 'signal', data: { box: 'signedEncryptedPayload' } });
  assert.deepEqual(await guest.next(), {
    t: 'signal',
    data: { box: 'signedEncryptedPayload' },
  });
  guest.send({ t: 'ping' });
  assert.deepEqual(await guest.next(), { t: 'pong' });

  guest.close();
  assert.deepEqual(await host.next(), { t: 'peer-left' });
  await assert.rejects(connect(draft.id).opened, /410/);
});

test('ends the room if a peer sends remote input over the signaling socket', async () => {
  const draft = await room();
  const host = await start(draft);
  const guest = connect(draft.id);
  await guest.opened;
  guest.send({ t: 'join', name: 'Guest', invite: draft.invite });
  assert.equal((await guest.next()).t, 'waiting');
  assert.equal((await host.next()).t, 'join-request');
  host.send({ t: 'accept' });
  assert.equal((await host.next()).t, 'admitted');
  assert.equal((await guest.next()).t, 'admitted');

  guest.send({ t: 'input', ev: { k: 'key', key: 'a', down: true } });
  assert.equal((await guest.next()).t, 'error');
  assert.deepEqual(await host.next(), { t: 'peer-left' });
});
