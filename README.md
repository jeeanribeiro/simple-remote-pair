<h1 align="center">ScreenInvite</h1>

<p align="center">
  Share your screen and grant mouse &amp; keyboard control for a live assistance session.<br>
  Invite a guest over the internet, or use the original LAN and VPN mode.
</p>

<p align="center">
  <a href="https://github.com/jeeanribeiro/simple-remote-pair/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jeeanribeiro/simple-remote-pair/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/simple-remote-pair"><img alt="npm" src="https://img.shields.io/npm/v/simple-remote-pair"></a>
  <img alt="node >= 20.19" src="https://img.shields.io/node/v/simple-remote-pair">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/github/license/jeeanribeiro/simple-remote-pair"></a>
</p>

<p align="center">
  <img src="docs/assets/guest.png" alt="Guest view: watching a shared screen live with remote control available" width="720">
</p>

## How it works

### ScreenInvite online beta

The new browser invitation flow is available from **Share over the internet**.
Start a session on the host, share the one-time link or QR, then approve the
guest. Guests start as viewers. A trusted desktop app can also grant mouse and
keyboard control after the host confirms they shared the full primary screen.

1. Build the browser client with `npm run build:client`.
2. Start the Worker locally with `npx wrangler dev`.
3. Open the desktop host or the Worker page in a desktop browser. Enter the
   Worker URL in **ScreenInvite service** and make an invitation. A regular
   browser can host sharing with view-only guests. The Tauri app owns the
   desktop control bridge.

For an internet deployment, use an account on **Workers Free** and deploy
with `npx wrangler login --device` followed by `npm run deploy:online`. Wrangler
reads `wrangler.jsonc` and provisions the SQLite Durable Objects for rooms and
device requests. Set
`VITE_SCREENINVITE_ORIGIN` at build time to prefill your deployed service
address. The Worker hosts the guest page and exchanges encrypted WebRTC
negotiation data. The invite link expires after five minutes, accepts one
guest, and a room ends when either participant leaves or after two hours.

Connections try LAN and STUN candidates first. The host can optionally enter
short-lived credentials for a TURN service they operate or have permission to
use. The app only uses that relay after the direct attempt fails. A deployment
that keeps Workers on the Free plan and excludes billable relay services from
the publisher's account has no monthly hosting bill from those components,
subject to the provider's Free quotas and availability.
Some cross-network sessions will need a private VPN or an operator-provided
relay. The existing LAN mode is still available from the home screen.
The [Coturn helper](ops/turn/) sets up an existing host and issues temporary
relay credentials without connecting a billing account.

See [SECURITY.md](SECURITY.md) for the boundaries of the online beta.

### My devices

Open **My devices** on the host's internet sharing screen, make the device
available, and share its private pairing link. The other person can name and
save the device in their browser on the same ScreenInvite service. When the
host is available, a saved device accepts one pending request for up to two
minutes. Local approval and selection of a screen are required to send a new,
one-time invitation. The session still starts in view-only mode.

Availability stops when the host leaves the page or after 30 minutes.
The host can replace the pairing link to revoke old copies. The desktop app
keeps its host identity in app-local storage across launches. The web guest's
list stays in the browser that saved it.

## Platform status

| Platform | Join from the browser | Share and allow control |
| --- | --- | --- |
| Windows | Chromium tested | Tauri desktop beta, single primary monitor |
| macOS | Browser client available | Tauri desktop build, screen capture and Accessibility need device testing |
| Linux | Browser client available | Tauri desktop build. X11 control needs device testing. [Wayland control](desktop/README.md#experimental-wayland-build) is opt-in and experimental |
| Android | Chromium online and touch controls tested in emulation | [Native host preview](mobile/android/), device testing pending |
| iOS | Browser client available, device testing pending | [Native view-only host preview](mobile/ios/) for iOS/iPadOS 27+, device testing pending |

### Local LAN mode

The host runs one small server on their machine. Everything else is a browser tab.

```mermaid
sequenceDiagram
    participant G as Guest (browser)
    participant S as Server (host machine)
    participant H as Host (browser)
    H->>S: create session → code ABC234
    G->>S: join with code
    S-->>H: guest connected
    H-->>G: WebRTC offer/answer via server, then P2P
    H->>G: 🖥 screen stream (WebRTC, peer-to-peer)
    G->>S: 🖱⌨ input events (WebSocket)
    S->>S: inject via robotjs → host OS
```

- **Screen video** goes browser-to-browser over WebRTC — the server only relays the handshake.
- **Mouse & keyboard events** go to the server, which validates them and injects them into the host OS with [@hurdlegroup/robotjs](https://github.com/hurdlegroup/robotjs) (prebuilt binaries — no compiler toolchain needed).
- **Sessions are gated by one-time codes**; the host can revoke control per guest, pause everyone, or kick.

## Quick start

```sh
npx simple-remote-pair
```

That prints your LAN URLs and a QR code. Open the URL, click **Start hosting**, share the 6-character code — done. Guests join from any modern browser; nothing to install on their side.

### Prefer a desktop app?

Download a native installer from the [latest release](https://github.com/jeeanribeiro/simple-remote-pair/releases/latest) — Windows (`.exe`), macOS (`.dmg`, Intel & Apple Silicon), or Linux (`.AppImage` / `.deb`). It's a single ~10 MB binary with **no Node.js required**: same web client, same protocol, with a native Rust server (see [`desktop/`](desktop/README.md)).

From a source checkout instead:

```sh
git clone https://github.com/jeeanribeiro/simple-remote-pair.git
cd simple-remote-pair
npm install && npm run build
npm start
```

### CLI options

| Flag | Default | What it does |
| --- | --- | --- |
| `-p, --port <n>` | `3000` | Port to listen on |
| `--host <addr>` | `0.0.0.0` | Address to bind |
| `--view-only` | off | Never inject input; guests can only watch |
| `--max-guests <n>` | `8` | Guests allowed per session |
| `--injector <kind>` | `auto` | `auto` \| `robotjs` \| `noop` \| `fake` |
| `-q, --quiet` | off | Only print errors |

If the native robotjs module can't load on your platform, the server keeps working in **view-only mode** instead of failing to start.

## Features

- **Multi-guest** — up to 8 guests per session, each with an independent control toggle
- **Take/release control** — guests click the screen to drive, double-tap <kbd>Esc</kbd> to release; window blur and disconnects auto-release every held key and button so nothing ever sticks on the host
- **Letterbox-accurate input** — pointer mapping accounts for `object-fit: contain`, so clicks land exactly where you aim at any window size
- **Fullscreen + Keyboard Lock** — in fullscreen (Chromium), even <kbd>Tab</kbd>, <kbd>Alt</kbd> and <kbd>Ctrl</kbd>+<kbd>W</kbd> reach the host
- **Live stats** — resolution, fps and round-trip time in the guest toolbar
- **QR join links** — in the terminal and in the host view
- **Accessible** — keyboard operable throughout, visible focus, screen-reader announcements, honors reduced-motion, no keyboard traps

<p align="center">
  <img src="docs/assets/host.png" alt="Host view: session code, QR join link, screen preview and guest list" width="720">
</p>

## LAN security model

This is a **trusted-network tool** — think office LAN, home network, or a VPN like Tailscale/WireGuard. It is not designed to face the public internet.

What the server enforces:

- Guests must present a valid **session code** (6 chars, 31-character unambiguous alphabet, generated with `crypto.randomInt`) before they can signal or send input. Repeated wrong codes disconnect the socket, so codes can't be brute-forced.
- Every inbound message is **schema-validated**; malformed traffic is dropped and repeat offenders are disconnected. Input is **rate-limited** per guest.
- WebSocket upgrades are **same-origin only** (cross-site pages can't drive the server), and hosts are capped per device.
- Input is only injected while the guest **has control**, the session **isn't paused**, and an injector is available. Revoking control releases everything the guest held.
- Static responses ship a strict **Content-Security-Policy** and friends; the WebSocket layer caps message sizes.
- The host can pause all control, revoke per guest, kick, or end the session at any time — ending it disconnects everyone.

What it deliberately does not do: TLS termination (put it behind a reverse proxy if you need `https://`), user accounts, or internet-facing NAT traversal (no STUN/TURN — LAN/VPN host candidates only).

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Known limitations

- **Share your entire primary display** for control mapping to line up — sharing a window or a secondary monitor still streams fine, but remote clicks map to the primary screen.
- Punctuation and accented characters are injected as text on key-down (robotjs can only toggle a fixed key set), so shortcuts like <kbd>Ctrl</kbd>+<kbd>/</kbd> may not register on the host.
- Outside fullscreen, the browser keeps a few reserved shortcuts (<kbd>Ctrl</kbd>+<kbd>W</kbd>, <kbd>Ctrl</kbd>+<kbd>T</kbd>…) for itself.

## Development

```sh
npm install
npm run dev          # Vite + session server in one process, one port
```

The dev server plugin attaches the WebSocket hub to Vite's own HTTP server, so hot reload and the signaling/input path share one origin. Set `SRP_INJECTOR=fake` to record injections in memory instead of moving your real mouse (inspect them at `/__test/injections`).

```sh
npm run verify       # lint + typecheck + unit tests + build
npm test             # vitest unit & integration tests
npm run test:e2e     # Playwright: real browsers, real WebRTC, fake injector
npm run test:online  # Playwright: real Worker signaling and WebRTC
npm run lint:fix     # Biome, auto-fix
```

The stack uses TypeScript, Vite, the browser's `RTCPeerConnection`, and a small validated JSON protocol shared between the client and server. The LAN CLI runtime depends on `ws`, `sirv`, and `uqr`, with optional `@hurdlegroup/robotjs` for local input. The Worker CLI requires Node 22 or newer. If the local Workers runtime fails on Windows, run it in WSL or set `SCREENINVITE_TEST_ORIGIN` to a live test deployment URL.

To test relay fallback with a TURN fixture you operate, run `npm run test:online`
with `SCREENINVITE_TEST_TURN`, `SCREENINVITE_TEST_TURN_USERNAME`, and
`SCREENINVITE_TEST_TURN_PASSWORD` set to the fixture URL and disposable
credentials. The test forces the first ICE attempt to fail and checks that
video reaches the guest over the relay.

Project layout:

```
src/shared/     wire protocol: message types + validators (used by both sides)
src/server/     session hub, input injection, keymap, CLI, static serving
src/client/     vanilla-TS views (home / host / guest), WebRTC, input capture
tests/          unit + integration (real WebSockets against the hub)
e2e/            Playwright: host↔guest flows over real WebRTC
online-e2e/     Playwright: internet invitations and consent
worker/         static browser assets and ephemeral signaling on Cloudflare
desktop/        Tauri desktop app — native Rust server, same client & protocol
mobile/         platform-native Android and iOS host previews
```

## Contributing

Issues and PRs are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © [Jean Ribeiro](https://jeanribeiro.dev)
