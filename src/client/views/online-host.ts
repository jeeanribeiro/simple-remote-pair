import { renderSVG } from 'uqr';
import { copyText, el, toast } from '../lib/dom.js';
import { HostSession, makeRelay, signalingOrigin } from '../lib/online.js';
import { WaylandCapture, waylandCaptureAvailable } from '../lib/wayland-capture.js';
import { deviceAvailability } from './device-availability.js';

const SERVICE_KEY = 'screeninvite-signaling-origin';

export function renderOnlineHost(root: HTMLElement): () => void {
  let session: HostSession | null = null;
  let stream: MediaStream | null = null;
  let wayland: WaylandCapture | null = null;
  let disposed = false;
  let controlAvailable = false;
  let controlActive = false;
  let controlReason = '';

  const originInput = el('input', {
    id: 'online-service',
    class: 'input',
    type: 'url',
    required: true,
    readonly: location.protocol === 'https:',
    placeholder: 'https://screeninvite.example.workers.dev',
  });
  let previousOrigin = '';
  try {
    previousOrigin = localStorage.getItem(SERVICE_KEY) ?? '';
  } catch {}
  originInput.value =
    location.protocol === 'https:'
      ? location.origin
      : previousOrigin || import.meta.env.VITE_SCREENINVITE_ORIGIN || '';
  const devices = deviceAvailability(() => signalingOrigin(originInput.value));
  originInput.addEventListener('input', () => devices.stop());

  const urlsInput = el('input', {
    id: 'relay-urls',
    class: 'input',
    placeholder: 'turns:relay.example.net:443',
    autocomplete: 'off',
  });
  const userInput = el('input', { id: 'relay-user', class: 'input', autocomplete: 'off' });
  const secretInput = el('input', {
    id: 'relay-password',
    class: 'input',
    type: 'password',
    autocomplete: 'off',
  });
  const start = el(
    'button',
    { class: 'btn btn-primary', type: 'submit' },
    'Share screen and create link',
  );
  const status = el('p', { class: 'hint', role: 'status' });
  const route = el('span', { class: 'pill', hidden: true }, '');
  const invite = el('input', {
    class: 'input',
    readonly: true,
    'aria-label': 'Guest invitation link',
  });
  const qr = el('div', { class: 'qr', 'aria-hidden': 'true' });
  const copy = el('button', { class: 'btn btn-ghost', type: 'button' }, 'Copy link');
  copy.addEventListener('click', async () => {
    if (await copyText(invite.value)) toast('Invite copied.');
    else invite.select();
  });
  const inviteCard = el(
    'section',
    { class: 'card', hidden: true },
    el('h2', {}, 'Invite one guest'),
    invite,
    copy,
    qr,
    el('p', { class: 'hint' }, 'Send this private link. The invitation expires in five minutes.'),
  );

  const preview = el('video', {
    class: 'preview',
    muted: true,
    autoplay: true,
    playsinline: true,
    hidden: true,
  });
  preview.muted = true;
  const request = el('section', { class: 'card', hidden: true });
  const control = el(
    'button',
    { class: 'btn btn-primary', type: 'button', disabled: true },
    'Allow control',
  );
  const primary = el('input', { type: 'checkbox' });
  const primaryLabel = el(
    'label',
    { class: 'switch-label' },
    primary,
    'I shared my entire primary monitor',
  );
  const portalCapture = el('input', { type: 'checkbox' });
  const controlStatus = el('p', { class: 'hint', role: 'status' }, 'The guest can only watch.');
  const controlCard = el(
    'section',
    { class: 'card', hidden: true },
    el('h2', {}, 'Guest controls'),
    primaryLabel,
    control,
    controlStatus,
  );

  const controlConfirmed = (): boolean =>
    Boolean(wayland) || (primary.checked && !primary.disabled);
  const syncControl = (): void => {
    const captureSurface = stream?.getVideoTracks()[0]?.getSettings().displaySurface;
    primaryLabel.hidden = Boolean(wayland);
    primary.disabled = captureSurface !== undefined && captureSurface !== 'monitor';
    control.disabled = !controlActive && (!controlAvailable || !controlConfirmed());
    control.textContent = controlActive ? 'Pause control' : 'Allow control';
    controlStatus.textContent = controlActive
      ? 'The guest currently has mouse and keyboard control.'
      : controlReason || 'The guest can only watch.';
  };
  primary.addEventListener('change', () => {
    if (!primary.checked) session?.grant(false);
    syncControl();
  });
  control.addEventListener('click', () => {
    if (controlConfirmed() || controlActive) session?.grant(!controlActive);
  });
  const clearSession = (): void => {
    invite.value = '';
    qr.replaceChildren();
    inviteCard.hidden = true;
    request.hidden = true;
    request.replaceChildren();
    controlCard.hidden = true;
    preview.hidden = true;
    preview.srcObject = null;
    route.hidden = true;
    primary.checked = false;
    controlAvailable = false;
    controlActive = false;
    controlReason = '';
    syncControl();
    start.disabled = false;
  };
  const stop = (): void => {
    session?.close();
    session = null;
    wayland?.close();
    wayland = null;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = null;
  };
  const setup = el(
    'form',
    { class: 'card join-form', id: 'online-setup' },
    el('h2', {}, 'Share over the internet'),
    el('label', { class: 'label', for: 'online-service' }, 'ScreenInvite service'),
    originInput,
    devices.panel,
    waylandCaptureAvailable()
      ? el(
          'label',
          { class: 'switch-label' },
          portalCapture,
          'Use the experimental Wayland capture and control',
        )
      : null,
    el(
      'details',
      {},
      el('summary', {}, 'Use my own TURN relay'),
      el(
        'div',
        { class: 'join-form' },
        el(
          'p',
          { class: 'hint' },
          'Optional. For networks where a direct connection cannot be established. Use short-lived credentials from your own relay provider.',
        ),
        el('label', { class: 'label', for: 'relay-urls' }, 'TURN URLs'),
        urlsInput,
        el('label', { class: 'label', for: 'relay-user' }, 'Temporary username'),
        userInput,
        el('label', { class: 'label', for: 'relay-password' }, 'Temporary password'),
        secretInput,
      ),
    ),
    start,
  );

  setup.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (session || start.disabled) return;
    start.disabled = true;
    status.textContent = 'Choose a screen to share.';
    try {
      const origin = signalingOrigin(originInput.value);
      const approvedRequest = devices.approvedRequest();
      const relay = makeRelay(urlsInput.value, userInput.value, secretInput.value);
      if (portalCapture.checked && waylandCaptureAvailable()) {
        wayland = new WaylandCapture();
        stream = await wayland.ready;
      } else {
        if (!navigator.mediaDevices?.getDisplayMedia) {
          throw new Error('Screen sharing is unavailable here. Open ScreenInvite on a desktop.');
        }
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      }
      if (disposed) {
        stop();
        return;
      }
      preview.srcObject = stream;
      syncControl();
      preview.hidden = false;
      setup.hidden = true;
      secretInput.value = '';
      try {
        localStorage.setItem(SERVICE_KEY, origin);
      } catch {}
      status.textContent = 'Creating your invitation…';
      const started = await HostSession.connect({
        origin,
        stream,
        ...(relay ? { relay } : {}),
        ...(wayland ? { controlBridge: wayland.bridge } : {}),
        onInvitation: (url) => {
          invite.value = url;
          qr.innerHTML = renderSVG(url, { border: 2 });
          inviteCard.hidden = false;
          void devices.sendInvitation(approvedRequest, url);
        },
        onGuest: (name) => {
          const allow = el('button', { class: 'btn btn-primary' }, 'Let in');
          const decline = el('button', { class: 'btn btn-ghost' }, 'Decline');
          allow.addEventListener('click', () => {
            session?.accept();
            invite.value = '';
            qr.replaceChildren();
            inviteCard.hidden = true;
            request.replaceChildren(
              el('h2', {}, name),
              el('p', { class: 'hint' }, 'Guest admitted.'),
            );
            controlCard.hidden = false;
          });
          decline.addEventListener('click', () => session?.reject());
          request.replaceChildren(
            el('h2', {}, 'Join request'),
            el('p', {}, `${name} wants to watch your screen.`),
            el('div', { class: 'join-link' }, allow, decline),
          );
          request.hidden = false;
        },
        onControlAvailable: (available, reason) => {
          controlAvailable = available;
          controlReason = reason ?? '';
          syncControl();
        },
        onControl: (enabled) => {
          controlActive = enabled;
          syncControl();
        },
        onRoute: (next) => {
          route.hidden = next === 'unknown';
          route.textContent = next === 'direct' ? 'Direct' : 'Via relay';
        },
        onStatus: (message) => {
          status.textContent = message;
        },
        onEnd: (message) => {
          stop();
          clearSession();
          setup.hidden = false;
          status.textContent = message;
        },
      });
      if (disposed || !stream) started.close();
      else session = started;
    } catch (error) {
      stop();
      clearSession();
      setup.hidden = false;
      status.textContent =
        error instanceof Error ? error.message : 'Could not start screen sharing.';
    }
  });

  root.append(
    el(
      'main',
      { class: 'host' },
      el(
        'header',
        { class: 'view-header' },
        el('a', { class: 'wordmark wordmark-sm', href: '#/' }, 'ScreenInvite'),
        route,
        el(
          'button',
          {
            class: 'btn btn-danger',
            onclick: () => {
              location.hash = '#/';
            },
          },
          'End session',
        ),
      ),
      status,
      el('div', { class: 'host-grid' }, setup, inviteCard, request, controlCard, preview),
    ),
  );

  return () => {
    disposed = true;
    devices.stop();
    stop();
  };
}
