import './styles.css';
import { isSessionCode } from '../shared/protocol.js';
import { initToastRegion } from './lib/dom.js';
import { isInviteToken } from './lib/online-crypto.js';
import { renderGuest } from './views/guest.js';
import { renderHome } from './views/home.js';
import { renderHost } from './views/host.js';
import { renderOnlineGuest } from './views/online-guest.js';
import { renderOnlineHost } from './views/online-host.js';
import { renderSavedDevices } from './views/saved-devices.js';

function mustGetRoot(): HTMLElement {
  const root = document.getElementById('app');
  if (!root) throw new Error('missing #app root');
  return root;
}

const app = mustGetRoot();
initToastRegion();

let cleanup: (() => void) | null = null;
let navigated = false;

function route(): void {
  cleanup?.();
  app.replaceChildren();

  const hash = location.hash.replace(/^#\/?/, '');
  const [page, param, invite, key] = hash.split('/');

  if (page === 'invite' && isInviteToken(param) && isInviteToken(invite) && isInviteToken(key)) {
    document.title = 'Invitation — ScreenInvite';
    cleanup = renderOnlineGuest(app, param, invite, key);
  } else if (page === 'online') {
    document.title = 'Share over the internet — ScreenInvite';
    cleanup = renderOnlineHost(app);
  } else if (page === 'devices' || page === 'save-device') {
    document.title = 'My devices — ScreenInvite';
    cleanup = renderSavedDevices(app, page === 'save-device');
  } else if (page === 'host') {
    document.title = 'Hosting — ScreenInvite';
    cleanup = renderHost(app);
  } else if (page === 'join' && param && isSessionCode(param.toUpperCase())) {
    document.title = 'Session — ScreenInvite';
    cleanup = renderGuest(app, param.toUpperCase());
  } else {
    document.title = 'ScreenInvite';
    cleanup = renderHome(app);
    if (hash !== '') history.replaceState(null, '', '#/');
  }

  // Move focus to the new view so keyboard and screen-reader users don't get
  // silently dropped to <body> on navigation. Skip the initial page load.
  if (navigated) {
    const main = app.querySelector('main');
    if (main) {
      main.setAttribute('tabindex', '-1');
      main.focus();
    }
  }
  navigated = true;
}

window.addEventListener('hashchange', route);
route();
