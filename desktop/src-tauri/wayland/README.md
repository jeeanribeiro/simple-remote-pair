# ScreenInvite Wayland backend

The desktop currently ships Wayland in view-only mode. This crate keeps the native implementation behind the standalone `native-capture` feature while it awaits end-to-end validation with a compositor and integration with the desktop’s WebRTC video track.

The host starts `PortalCapture::request` from an attended action. `start_frames` reads the monitor approved through that portal session over the supplied PipeWire connection. `CaptureFrames::next_frame` yields the latest packed RGBA frame for the media sender. The desktop may call `approve_input` from its local approval UI after it has put that capture on the guest’s video track. Keep the grant alive only for that guest, renew it from the host, and revoke on handoff or disconnect. `ControlGrant::closed` lets the desktop stop showing the permission as active if the capture or portal closes. Mobile taps can use the pointer events.

The backend requires ScreenCast portal version 6 or newer and a compositor that grants both keyboard and pointer access. It currently accepts verified, uncropped, unrotated CPU-mappable frames. It closes the frame source if the selected PipeWire graph no longer matches or the negotiated geometry changes.

## Local verification

On Linux, install a C compiler, `pkg-config`, libclang, the PipeWire 1.0 development headers, PipeWire, WirePlumber, and `dbus-run-session`. Run the following from this crate’s directory.

```sh
cargo test --locked --features native-capture
sh tests/smoke-pipewire.sh
```

The smoke test starts a private PipeWire graph and a recording D-Bus portal. It checks the source identity, copied pixels, coordinate conversion, and key and button release when the stream disappears. It also verifies that a rotated stream is rejected. The test producer supplies synthetic pixels and a mock portal records input calls.
