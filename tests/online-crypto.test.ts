import { describe, expect, it } from 'vitest';
import {
  base64url,
  isInviteToken,
  newInvitation,
  SignalCipher,
} from '../src/client/lib/online-crypto.js';

describe('private online signaling', () => {
  it('binds the public room ID to the private host token', async () => {
    const invite = await newInvitation();
    const expected = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(invite.token));
    expect(invite.room).toBe(base64url(new Uint8Array(expected)));
    expect([invite.room, invite.token, invite.invite, invite.key].every(isInviteToken)).toBe(true);
    expect(new Set(Object.values(invite)).size).toBe(4);
  });

  it('authenticates each direction and rejects reflection, replay, and a wrong key', async () => {
    const { room, key } = await newInvitation();
    const host = await SignalCipher.create(key, room, 'host');
    const guest = await SignalCipher.create(key, room, 'guest');
    const wrongGuest = await SignalCipher.create((await newInvitation()).key, room, 'guest');
    const content = { sdp: 'test offer', credential: 'relay-only' };
    const offer = await host.seal(content);
    const answer = await guest.seal({ sdp: 'test answer' });

    expect(offer).not.toContain(content.credential);
    await expect(host.open(offer)).rejects.toThrow();
    await expect(wrongGuest.open(offer)).rejects.toThrow();
    await expect(guest.open(offer)).resolves.toEqual(content);
    await expect(guest.open(offer)).rejects.toThrow();
    await expect(host.open(answer)).resolves.toEqual({ sdp: 'test answer' });
    await expect(guest.open(await host.seal({ finished: true }))).resolves.toEqual({
      finished: true,
    });
  });

  it('cannot replay a valid packet to a different room', async () => {
    const { room, key } = await newInvitation();
    const host = await SignalCipher.create(key, room, 'host');
    const otherGuest = await SignalCipher.create(key, (await newInvitation()).room, 'guest');
    await expect(otherGuest.open(await host.seal({ sdp: 'test offer' }))).rejects.toThrow();
  });
});
