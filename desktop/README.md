# ScreenInvite desktop

A native desktop app packaged with [Tauri](https://tauri.app). The [releases page](https://github.com/jeeanribeiro/simple-remote-pair/releases) lists published Windows, macOS, and Linux installers.

## Why a desktop app

The desktop package embeds the web client and runs its local service in Rust
using Axum and [Enigo](https://github.com/enigo-rs/enigo). It uses the operating
system's webview. In the online beta you can grant a guest control separately
after approving their one-time invitation.

```
             ┌─────────────────── desktop app (one binary) ──────────────────┐
   guests ──▶│  axum server (0.0.0.0)  ─┬─  embedded web client (host view)  │
  (browser)  │  session hub + enigo     │   loaded in the Tauri window       │
             └──────────────────────────┴────────────────────────────────────┘
```

The window loads the host view on `localhost` (a secure context, required for
screen capture); the server binds all interfaces so guests on your LAN/VPN can
reach it, and injects the LAN address into the page so join links and the QR
code point somewhere guests can actually open.

## Building from source

Prerequisites include [Rust](https://rustup.rs), Node.js 20.19+, and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS.

```sh
# from the repository root
npm install
npm run desktop:dev      # run the app against a debug build
npm run desktop:build    # produce installers in desktop/src-tauri/target/release/bundle
```

Both scripts build the web client first (into `dist/client`), which the Rust
binary embeds at compile time via `rust-embed`.

## Experimental Wayland build

Install the PipeWire and portal prerequisites in the [Wayland backend](src-tauri/wayland/README.md).
On a Linux system running Wayland:

```sh
npm run desktop:dev -- --features wayland-experimental
```

Under **Share over the internet**, select **Use the experimental Wayland
capture and control**. Pick a display in the compositor portal, approve your
guest, then use **Allow control** if the portal grants pointer and keyboard
access. Frames and commands remain bound to the selected capture. The backend
and browser transport have synthetic integration tests. Validation with a real
GNOME or KDE compositor is pending, and regular builds use view-only Wayland.
The Linux amd64 beta package is built on Ubuntu 24.04 with glibc 2.39 and
requires PipeWire 1.0 or newer, GTK 3, and WebKitGTK 4.1.

## Layout

```
desktop/src-tauri/
  src/
    main.rs       Tauri entry: starts the server, opens the window
    server.rs     axum HTTP + WebSocket server, embeds dist/client
    hub.rs        session hub — the Rust port of src/server/hub.ts
    injector.rs   enigo input injection on a dedicated thread
    keymap.rs     KeyboardEvent.key → enigo key mapping
    protocol.rs   the wire protocol, mirroring src/shared/protocol.ts
  tauri.conf.json Tauri + bundle configuration
```

The security model is identical to the CLI (see the [main README](../README.md#security-model)):
session codes gate everything, input is validated and gated on control, and
WebSocket upgrades are same-origin only.
