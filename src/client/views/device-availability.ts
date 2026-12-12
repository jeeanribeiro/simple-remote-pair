import { DeviceCipher, loadOwner, openDeviceChannel, pairingLink } from '../lib/devices.js';
import { copyText, el } from '../lib/dom.js';
import { isInviteToken } from '../lib/online-crypto.js';

interface Request {
  id: string;
  name: string;
}

export function deviceAvailability(getOrigin: () => string) {
  const start = el(
    'button',
    { class: 'btn btn-ghost', type: 'button' },
    'Make this device available',
  );
  const reset = el(
    'button',
    { class: 'btn btn-ghost', type: 'button', hidden: true },
    'Replace device link',
  );
  const share = el('input', {
    class: 'input',
    readonly: true,
    'aria-label': 'Device pairing link',
  });
  const copy = el('button', { class: 'btn btn-ghost', type: 'button' }, 'Copy device link');
  const link = el(
    'div',
    { class: 'join-form', hidden: true },
    el(
      'p',
      { class: 'hint' },
      'Share this private link once with someone allowed to send you requests.',
    ),
    el('div', { class: 'join-link' }, share, copy),
    reset,
  );
  const request = el('div', { class: 'join-form', hidden: true });
  const status = el('p', { class: 'hint', role: 'status' });
  const panel = el(
    'details',
    {},
    el('summary', {}, 'My devices'),
    el(
      'div',
      { class: 'join-form' },
      el('p', { class: 'hint' }, 'Stay on this page to accept requests for up to 30 minutes.'),
      start,
      link,
      request,
      status,
    ),
  );

  let channel: WebSocket | null = null;
  let cipher: DeviceCipher | null = null;
  let pending: Request | null = null;
  let verifying: string | null = null;
  let approved: string | null = null;
  let generation = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const recent = new Set<string>();

  function clearRequest(): void {
    pending = null;
    verifying = null;
    approved = null;
    request.hidden = true;
    request.replaceChildren();
  }

  function stop(message = ''): void {
    generation += 1;
    clearTimeout(expiry);
    channel?.close();
    channel = null;
    cipher = null;
    share.value = '';
    link.hidden = true;
    reset.hidden = true;
    clearRequest();
    start.disabled = false;
    start.textContent = 'Make this device available';
    status.textContent = message;
  }

  function showRequest(incoming: Request): void {
    pending = incoming;
    const approve = el(
      'button',
      { class: 'btn btn-primary', type: 'button' },
      'Approve device request',
    );
    const deny = el('button', { class: 'btn btn-ghost', type: 'button' }, 'Decline request');
    approve.addEventListener('click', () => {
      approved = incoming.id;
      approve.disabled = true;
      status.textContent = 'Select “Share screen and create link” to send a one-time invitation.';
    });
    deny.addEventListener('click', () => {
      if (channel?.readyState === WebSocket.OPEN)
        channel.send(JSON.stringify({ t: 'reject', request: incoming.id }));
      clearRequest();
      status.textContent = 'Request declined.';
    });
    request.replaceChildren(
      el('p', {}, `${incoming.name} wants to start an assistance session.`),
      el('div', { class: 'join-link' }, approve, deny),
    );
    request.hidden = false;
  }

  async function open(replace: boolean): Promise<void> {
    stop();
    start.disabled = true;
    const current = generation;
    try {
      const origin = getOrigin();
      const device = await loadOwner(origin, replace);
      const key = await DeviceCipher.create(device);
      if (current !== generation) return;
      cipher = key;
      channel = openDeviceChannel(
        origin,
        device.id,
        { t: 'available', owner: device.owner, access: device.access },
        (message) => {
          if (current !== generation) return;
          if (message.t === 'ready') {
            share.value = pairingLink(origin, device);
            link.hidden = false;
            reset.hidden = false;
            start.disabled = false;
            start.textContent = 'Stop accepting requests';
            status.textContent = 'Available for requests.';
            expiry = setTimeout(() => stop('Availability expired.'), 30 * 60_000);
          } else if (
            message.t === 'cancelled' &&
            (pending?.id === message.request || verifying === message.request)
          ) {
            clearRequest();
            status.textContent = 'The request ended.';
          } else if (message.t === 'delivered' && approved && approved === message.request) {
            stop('Invitation sent.');
          } else if (message.t === 'unavailable')
            stop(
              'This device is already available in another window or the service is unavailable.',
            );
          else if (
            message.t === 'request' &&
            typeof message.request === 'string' &&
            isInviteToken(message.request) &&
            typeof message.box === 'string'
          ) {
            const id = message.request;
            if (recent.has(id)) {
              if (channel?.readyState === WebSocket.OPEN)
                channel.send(JSON.stringify({ t: 'reject', request: id }));
              return;
            }
            if (recent.size >= 256) {
              stop('Too many requests. Make this device available again.');
              recent.clear();
              return;
            }
            recent.add(id);
            verifying = id;
            void key
              .open(id, 'requester', message.box)
              .then((alias) => {
                if (current !== generation || verifying !== id) return;
                verifying = null;
                const name =
                  alias
                    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '')
                    .trim()
                    .slice(0, 48) || 'Saved contact';
                showRequest({ id, name });
              })
              .catch(() => {
                if (current === generation && channel?.readyState === WebSocket.OPEN)
                  channel.send(JSON.stringify({ t: 'reject', request: id }));
              });
          }
        },
        () => {
          if (current === generation) stop('Availability ended.');
        },
      );
    } catch {
      if (current === generation)
        stop('Check the ScreenInvite service address and make sure this device can save its link.');
    }
  }

  start.addEventListener('click', () => {
    if (channel) stop('Availability ended.');
    else void open(false);
  });
  reset.addEventListener('click', () => {
    void open(true);
  });
  copy.addEventListener('click', async () => {
    if (await copyText(share.value)) status.textContent = 'Device link copied.';
    else share.select();
  });

  async function sendInvitation(id: string | null, url: string): Promise<void> {
    const current = generation;
    if (!id || id !== approved || !cipher || channel?.readyState !== WebSocket.OPEN) {
      stop();
      return;
    }
    try {
      const box = await cipher.seal(id, 'owner', url);
      if (current === generation && id === approved && channel?.readyState === WebSocket.OPEN) {
        channel.send(JSON.stringify({ t: 'invitation', request: id, box }));
      }
    } catch {
      if (current === generation)
        stop('Could not deliver the invitation. Copy the link to share it.');
    }
  }

  return { panel, approvedRequest: () => approved, stop, sendInvitation };
}
