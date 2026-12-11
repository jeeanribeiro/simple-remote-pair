# Security policy

simple-remote-pair injects mouse and keyboard input into the host machine, so security reports are taken seriously.

## LAN scope and threat model

The tool is designed for **trusted networks** (LAN or VPN). The session code is the authentication boundary: anyone who can reach the server *and* present a valid code can watch the stream and — unless restricted — control the host. It is not designed to be exposed to the public internet, and reports assuming an internet-facing deployment will be treated as documentation issues rather than vulnerabilities.

In scope, for example:

- Controlling a host or receiving the stream **without** a valid session code
- Escalating from view-only to control without the host granting it
- Input injection that survives kick/revoke/pause, or crashes the server with crafted messages

## Reporting

Please **do not open a public issue** for vulnerabilities. Use GitHub's private vulnerability reporting on this repository ("Report a vulnerability" under the Security tab). You can expect an acknowledgement within a week.

## Supported versions

Only the latest release receives security fixes.

## ScreenInvite online beta

The online flow is a separate, one-to-one assisted session. Its Worker has
only signaling access. The fragment of a private invitation contains the
key for authenticated encryption of signaling messages, including any
temporary TURN configuration. Share invitations privately and only approve
guests you trust.

Guests join in view-only mode. The host must grant mouse and keyboard access
in the desktop app. Input is gated locally and revoked on disconnect, pause,
or session end. Control is for the verified full primary display. Keep other
capture sources in view-only mode.

The online Worker serves its own browser client. Use the original LAN hub
on a trusted network.

Saved-device links are long-lived access to request assistance. Keep them
private and replace a link if it has been shared accidentally. Device
availability requires an open host view and expires after 30 minutes. A
saved-device request grants neither capture nor input. The host still approves
each request, selects a capture source, and grants control separately. The
device inbox forwards encrypted invitations and keeps connection state only
while the attending parties are connected.
