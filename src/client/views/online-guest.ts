import { MAX_GUEST_NAME_LENGTH } from '../../shared/protocol.js';
import { el, toast } from '../lib/dom.js';
import { GuestSession } from '../lib/online.js';
import { OnlineGuestInput } from '../lib/online-guest-input.js';
import { type StreamStats, watchStats } from '../lib/stats.js';
import './online-guest.css';

function button(label: string, onClick: () => void, style = 'btn-ghost'): HTMLButtonElement {
  return el('button', { type: 'button', class: `btn ${style}`, onclick: onClick }, label);
}

/** A guest opens an invite in any supported browser without installing the host. */
export function renderOnlineGuest(
  root: HTMLElement,
  room: string,
  invite: string,
  key: string,
): () => void {
  const listeners = new AbortController();
  const opts = { signal: listeners.signal };
  let session: GuestSession | null = null;
  let closed = false;
  let ended = false;
  let joined = false;
  let hostGranted = false;
  let mediaReady = false;
  let zoom = 1;
  let trackpad = false;
  let stopStats: (() => void) | null = null;
  let statsPeer: RTCPeerConnection | null = null;
  let streamEvents: AbortController | null = null;

  const main = el('main', { class: 'online-guest' });
  const status = el('span', { class: 'pill', role: 'status' }, 'Online invitation');
  const route = el('span', { class: 'pill hidden' });
  const stats = el('span', { class: 'stats-badge', 'aria-label': 'Stream statistics' });
  const video = el('video', { autoplay: true, playsinline: true, 'aria-label': 'Remote screen' });
  const pointer = el('span', {
    class: 'online-guest-pointer',
    'aria-hidden': 'true',
    hidden: true,
  });
  const stage = el(
    'div',
    { class: 'online-guest-stage hidden', tabindex: '0', 'aria-label': 'Remote screen' },
    video,
    pointer,
  );

  const title = el('h1', {}, 'Join a session');
  const message = el('p', {}, 'Enter your name so the host knows who is connecting.');
  const name = el('input', {
    class: 'input',
    id: 'screeninvite-guest-name',
    name: 'name',
    autocomplete: 'nickname',
    maxlength: String(MAX_GUEST_NAME_LENGTH),
    required: true,
  });
  const join = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Ask to join');
  const form = el(
    'form',
    { class: 'online-guest-form' },
    el('label', { class: 'label', for: name.id }, 'Your name'),
    name,
    join,
  );
  const welcome = el('section', { class: 'card online-guest-welcome' }, title, message, form);

  const controlState = el('span', { class: 'pill', role: 'status' }, 'View only');
  const editor = el('input', {
    class: 'input',
    id: 'screeninvite-remote-text',
    type: 'text',
    maxlength: '24',
    autocomplete: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
  });
  const editorForm = el(
    'form',
    { class: 'online-guest-text-form' },
    el('label', { class: 'label', for: editor.id }, 'Text to type on the remote device'),
    editor,
    el('button', { class: 'btn btn-primary', type: 'submit' }, 'Send text'),
  );
  const editorPanel = el('div', { class: 'online-guest-editor hidden' }, editorForm);

  const modifiers = new Set<string>();
  const modifierButtons = new Map<string, HTMLButtonElement>();
  const keyBar = el('div', { class: 'online-guest-actions', 'aria-label': 'Remote keyboard keys' });
  for (const [label, code] of [
    ['Ctrl', 'Control'],
    ['Alt', 'Alt'],
    ['Shift', 'Shift'],
    ['Meta', 'Meta'],
  ] as const) {
    const toggle = button(label, () => {
      if (modifiers.has(code)) modifiers.delete(code);
      else modifiers.add(code);
      toggle.setAttribute('aria-pressed', String(modifiers.has(code)));
    });
    toggle.setAttribute('aria-pressed', 'false');
    modifierButtons.set(code, toggle);
    keyBar.append(toggle);
  }
  for (const [label, code] of [
    ['Tab', 'Tab'],
    ['Backspace', 'Backspace'],
    ['Enter', 'Enter'],
    ['Esc', 'Escape'],
  ] as const) {
    keyBar.append(
      button(label, () => {
        input.stroke(code, [...modifiers]);
        resetModifiers();
      }),
    );
  }
  editorPanel.append(keyBar);

  function resetModifiers(): void {
    modifiers.clear();
    for (const item of modifierButtons.values()) item.setAttribute('aria-pressed', 'false');
  }

  function showKeyboard(show: boolean): void {
    editorPanel.classList.toggle('hidden', !show);
    keyboardBtn.setAttribute('aria-expanded', String(show));
    if (show) editor.focus();
    else {
      editor.value = '';
      resetModifiers();
    }
  }

  const keyboardBtn = button('Keyboard', () =>
    showKeyboard(editorPanel.classList.contains('hidden')),
  );
  keyboardBtn.setAttribute('aria-expanded', 'false');
  const modeBtn = button('Touch mode', () => {
    trackpad = !trackpad;
    input.setMode(trackpad ? 'trackpad' : 'touch');
    modeBtn.textContent = trackpad ? 'Trackpad mode' : 'Touch mode';
    modeBtn.setAttribute('aria-pressed', String(trackpad));
    trackpadTools.classList.toggle('hidden', !trackpad);
  });
  modeBtn.setAttribute('aria-label', 'Trackpad mode');
  modeBtn.setAttribute('aria-pressed', 'false');
  const trackpadTools = el(
    'div',
    { class: 'online-guest-actions hidden' },
    button('Scroll up', () => input.scroll(3)),
    button('Scroll down', () => input.scroll(-3)),
  );
  const touchTools = el(
    'div',
    { class: 'online-guest-actions hidden' },
    modeBtn,
    button('Right click', () => input.clickCursor(2)),
    keyboardBtn,
    trackpadTools,
  );
  const take = button('Take control', () => {
    if (input.active) input.release();
    else if (canTakeControl()) input.take();
    updateControl();
  });
  take.hidden = true;

  const zoomOut = button('−', () => input.setZoom(zoom - 0.5));
  zoomOut.setAttribute('aria-label', 'Zoom out');
  const zoomIn = button('+', () => input.setZoom(zoom + 0.5));
  zoomIn.setAttribute('aria-label', 'Zoom in');
  const fit = button('Fit screen', () => input.setZoom(1, { x: 0, y: 0 }));
  zoomOut.disabled = true;
  fit.disabled = true;
  const fullscreen = button('Fullscreen', () => {
    const toggle =
      document.fullscreenElement === main ? document.exitFullscreen() : main.requestFullscreen();
    void toggle.catch(() =>
      toast('Fullscreen is unavailable here. Try rotating your device.', 'info'),
    );
  });
  fullscreen.hidden = !document.fullscreenEnabled || typeof main.requestFullscreen !== 'function';
  const toolbar = el(
    'aside',
    { class: 'online-guest-toolbar hidden', 'aria-label': 'Session controls' },
    el(
      'div',
      { class: 'online-guest-actions' },
      controlState,
      take,
      zoomOut,
      zoomIn,
      fit,
      fullscreen,
    ),
    touchTools,
    editorPanel,
  );

  const input = new OnlineGuestInput(stage, video, pointer, {
    send: (event) => session?.sendInput(event),
    releaseRemote: () => session?.releaseInput(),
    onRelease: updateControl,
    onZoom: (value) => {
      zoom = value;
      zoomOut.disabled = value <= 1;
      zoomIn.disabled = value >= 4;
      fit.disabled = value <= 1;
    },
  });

  function canTakeControl(): boolean {
    return (
      mediaReady && hostGranted && !ended && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    );
  }

  function updateControl(): void {
    const available = canTakeControl();
    take.hidden = !available && !input.active;
    take.textContent = input.active ? 'Release control' : 'Take control';
    take.classList.toggle('btn-primary', available && !input.active);
    take.classList.toggle('btn-ghost', !available || input.active);
    controlState.textContent = input.active
      ? 'You are controlling'
      : available
        ? 'Control available'
        : 'View only';
    stage.setAttribute(
      'aria-label',
      input.active ? 'Remote screen. Press Escape to release control.' : 'Remote screen',
    );
    touchTools.classList.toggle('hidden', !input.active);
    if (!input.active) showKeyboard(false);
  }

  function showStats(value: StreamStats): void {
    const parts: string[] = [];
    if (value.width && value.height) parts.push(`${value.width} × ${value.height}`);
    if (value.fps) parts.push(`${Math.round(value.fps)} fps`);
    if (value.rttMs !== undefined) parts.push(`${value.rttMs} ms`);
    stats.textContent = parts.join(' · ');
  }

  function monitorStats(): void {
    const next = session?.connection ?? null;
    if (statsPeer === next) return;
    stopStats?.();
    statsPeer = next;
    stopStats = next ? watchStats(next, showStats) : null;
  }

  function setMedia(ready: boolean): void {
    const focusWasInWelcome = welcome.contains(document.activeElement);
    mediaReady = ready;
    welcome.classList.toggle('hidden', ready);
    stage.classList.toggle('hidden', !ready);
    toolbar.classList.toggle('hidden', !ready);
    if (!ready) input.release();
    updateControl();
    if (ready && focusWasInWelcome) stage.focus({ preventScroll: true });
  }

  function sessionEnded(reason: string): void {
    if (closed || ended) return;
    ended = true;
    hostGranted = false;
    setMedia(false);
    streamEvents?.abort();
    stopStats?.();
    stats.textContent = '';
    route.classList.add('hidden');
    video.srcObject = null;
    const active = session;
    session = null;
    active?.close();
    status.textContent = 'Disconnected';
    title.textContent = 'Session ended';
    message.textContent = reason;
    form.classList.add('hidden');
    title.tabIndex = -1;
    title.focus();
  }

  async function connect(): Promise<void> {
    const displayName = name.value.trim();
    if (joined || closed || ended) return;
    if (!displayName) {
      name.setCustomValidity('Enter your name to join.');
      name.reportValidity();
      return;
    }
    joined = true;
    join.disabled = true;
    form.classList.add('hidden');
    status.textContent = 'Connecting…';
    title.textContent = 'Joining the session';
    message.textContent = 'Wait for the host to let you in.';
    try {
      const next = await GuestSession.connect({
        room,
        invite,
        key,
        name: displayName,
        onStatus: (text) => {
          if (!closed && !ended) {
            status.textContent = text;
            if (!mediaReady) message.textContent = text;
          }
        },
        onStream: (stream) => {
          if (closed || ended) return;
          streamEvents?.abort();
          streamEvents = new AbortController();
          video.srcObject = stream;
          const handleTrackEnd = () => {
            if (stream.getVideoTracks().some((track) => track.readyState === 'live')) return;
            video.srcObject = null;
            title.textContent = 'Waiting for the screen';
            message.textContent = 'The host can restart screen sharing.';
            setMedia(false);
          };
          const trackOpts = { signal: streamEvents.signal };
          stream.addEventListener('removetrack', handleTrackEnd, trackOpts);
          for (const track of stream.getVideoTracks())
            track.addEventListener('ended', handleTrackEnd, trackOpts);
          setMedia(stream.getVideoTracks().length > 0);
          monitorStats();
        },
        onControl: (enabled) => {
          if (closed || ended) return;
          hostGranted = enabled;
          if (!enabled) input.release();
          updateControl();
        },
        onRoute: (kind) => {
          if (closed || ended) return;
          route.textContent = kind === 'direct' ? 'Direct' : kind === 'relay' ? 'Via relay' : '';
          route.classList.toggle('hidden', kind === 'unknown');
          monitorStats();
        },
        onEnd: sessionEnded,
      });
      if (closed || ended) next.close();
      else {
        session = next;
        monitorStats();
      }
    } catch (error) {
      sessionEnded(
        error instanceof Error ? error.message : 'Could not connect. Ask for a new invite.',
      );
    }
  }

  video.addEventListener('loadeddata', updateControl, opts);
  name.addEventListener('input', () => name.setCustomValidity(''), opts);
  form.addEventListener(
    'submit',
    (event) => {
      event.preventDefault();
      void connect();
    },
    opts,
  );
  editorForm.addEventListener(
    'submit',
    (event) => {
      event.preventDefault();
      let selected = [...modifiers];
      for (const character of editor.value) {
        const keys =
          /[A-Z]/.test(character) && !selected.includes('Shift')
            ? [...selected, 'Shift']
            : selected;
        input.stroke(character, keys);
        selected = [];
      }
      editor.value = '';
      resetModifiers();
    },
    opts,
  );
  document.addEventListener(
    'fullscreenchange',
    () => {
      fullscreen.textContent =
        document.fullscreenElement === main ? 'Exit fullscreen' : 'Fullscreen';
    },
    opts,
  );
  const leave = button(
    'Leave',
    () => {
      location.hash = '#/';
    },
    'btn-danger',
  );
  main.append(
    el(
      'header',
      { class: 'view-header' },
      el('a', { class: 'wordmark wordmark-sm', href: '#/' }, 'ScreenInvite'),
      status,
      route,
      stats,
      el('span', { class: 'spacer' }),
      leave,
    ),
    el('div', { class: 'online-guest-body' }, welcome, stage),
    toolbar,
  );
  root.append(main);

  function cleanup(): void {
    if (closed) return;
    closed = true;
    input.dispose();
    session?.close();
    session = null;
    streamEvents?.abort();
    stopStats?.();
    video.srcObject = null;
    listeners.abort();
  }

  window.addEventListener('pagehide', cleanup, opts);
  return cleanup;
}
