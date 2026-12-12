import {
  DeviceCipher,
  deviceRequestId,
  loadDevices,
  openDeviceChannel,
  readPairingLink,
  type SavedDevice,
  storeDevices,
} from '../lib/devices.js';
import { el } from '../lib/dom.js';
import { isInviteToken } from '../lib/online-crypto.js';

export function renderSavedDevices(root: HTMLElement, importing = false): () => void {
  const prefilled = importing ? readPairingLink(location.href) : null;
  if (importing) history.replaceState(null, '', '#/devices');
  let list = loadDevices();
  let socket: WebSocket | null = null;
  let epoch = 0;
  const listing = el('div', { class: 'join-form' });
  const state = el('p', { class: 'hint', role: 'status' });
  const caller = el('input', {
    id: 'request-alias',
    class: 'input',
    maxlength: '48',
    autocomplete: 'nickname',
  });
  const pairing = el('input', {
    id: 'pairing-link',
    type: 'url',
    class: 'input',
    required: true,
    autocomplete: 'off',
  });
  if (prefilled)
    pairing.value = `${location.origin}/#/save-device/${prefilled.id}/${prefilled.access}/${prefilled.key}`;
  const name = el('input', {
    id: 'device-nickname',
    class: 'input',
    maxlength: '48',
    required: true,
  });
  const cancel = el(
    'button',
    { class: 'btn btn-ghost', type: 'button', hidden: true },
    'Cancel request',
  );

  function stop(message?: string): void {
    epoch += 1;
    socket?.close();
    socket = null;
    cancel.hidden = true;
    if (message) state.textContent = message;
  }

  async function request(device: SavedDevice): Promise<void> {
    stop();
    const current = epoch;
    let completed = false;
    state.textContent = `Contacting ${device.name}…`;
    cancel.hidden = false;
    try {
      const requestId = deviceRequestId();
      const cipher = await DeviceCipher.create(device);
      const box = await cipher.seal(requestId, 'requester', caller.value.trim() || 'Saved contact');
      if (current !== epoch) return;
      socket = openDeviceChannel(
        location.origin,
        device.id,
        { t: 'request', access: device.access, request: requestId, box },
        (message) => {
          if (current !== epoch) return;
          if (message.t === 'waiting') {
            state.textContent =
              'Request delivered. Waiting for someone at the device to approve it…';
          } else if (message.t === 'invitation' && typeof message.box === 'string') {
            completed = true;
            void cipher
              .open(requestId, 'owner', message.box)
              .then((invitation) => {
                if (current !== epoch) return;
                const url = new URL(invitation);
                const [hash, page, room, token, key, trailing] = url.hash.split('/');
                if (
                  url.origin !== location.origin ||
                  url.pathname !== '/' ||
                  url.search ||
                  url.username ||
                  url.password ||
                  hash !== '#' ||
                  page !== 'invite' ||
                  !isInviteToken(room) ||
                  !isInviteToken(token) ||
                  !isInviteToken(key) ||
                  trailing !== undefined
                )
                  throw new Error('Invalid invitation.');
                location.hash = url.hash;
              })
              .catch(() => {
                if (current === epoch) stop('The invitation could not be verified.');
              });
          } else if (message.t === 'declined') stop('The host declined your request.');
          else if (message.t === 'busy') stop('The host is already reviewing a request.');
          else if (message.t === 'unavailable')
            stop('The device is unavailable or this link was replaced.');
        },
        () => {
          if (!completed && current === epoch)
            stop('The device did not respond. Try again when the host is available.');
        },
      );
    } catch {
      if (current === epoch) stop('Could not send a device request.');
    }
  }

  function save(next: SavedDevice[], message: string): boolean {
    try {
      storeDevices(next);
      list = next;
      state.textContent = message;
      renderList();
      return true;
    } catch {
      state.textContent = 'This browser could not save the device list.';
      return false;
    }
  }

  function renderList(): void {
    listing.replaceChildren();
    if (!list.length) listing.append(el('p', { class: 'hint' }, 'No saved devices yet.'));
    for (const device of list) {
      const connect = el(
        'button',
        { class: 'btn btn-primary', type: 'button' },
        `Request ${device.name}`,
      );
      connect.addEventListener('click', () => {
        void request(device);
      });
      const remove = el(
        'button',
        { class: 'btn btn-ghost', type: 'button', 'aria-label': `Remove ${device.name}` },
        'Remove',
      );
      remove.addEventListener('click', () => {
        stop();
        save(
          list.filter((item) => item.id !== device.id),
          `${device.name} removed.`,
        );
      });
      listing.append(el('div', { class: 'join-link' }, connect, remove));
    }
  }

  const form = el(
    'form',
    { class: 'join-form' },
    el('label', { class: 'label', for: 'pairing-link' }, 'Device link'),
    pairing,
    el('label', { class: 'label', for: 'device-nickname' }, 'Device name'),
    name,
    el('button', { class: 'btn btn-primary', type: 'submit' }, 'Save device'),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const device = readPairingLink(pairing.value.trim());
    const nickname = name.value.trim();
    if (!device || !nickname) {
      state.textContent = 'Enter a device link from this ScreenInvite service and a device name.';
      return;
    }
    if (!list.some((item) => item.id === device.id) && list.length >= 24) {
      state.textContent = 'Remove a device before saving another.';
      return;
    }
    if (
      save(
        [{ ...device, name: nickname }, ...list.filter((item) => item.id !== device.id)],
        `${nickname} saved.`,
      )
    )
      form.reset();
  });
  cancel.addEventListener('click', () => stop('Request cancelled.'));
  renderList();
  root.append(
    el(
      'main',
      { class: 'page' },
      el('div', { class: 'topbar' }, el('a', { href: '#/' }, 'ScreenInvite')),
      el('h1', {}, 'My devices'),
      el(
        'section',
        { class: 'card join-form' },
        el('h2', {}, 'Saved devices'),
        el('label', { class: 'label', for: 'request-alias' }, 'Your name'),
        caller,
        listing,
        cancel,
        state,
      ),
      el('section', { class: 'card' }, el('h2', {}, 'Add a device'), form),
    ),
  );
  return stop;
}
