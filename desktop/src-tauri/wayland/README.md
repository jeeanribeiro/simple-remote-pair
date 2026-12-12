# ScreenInvite Wayland backend

Standard desktop builds offer Wayland in view-only mode. The Linux desktop flag `wayland-experimental` adds the window-authenticated localhost bridge. Use it for compositor and WebRTC integration testing.

The host starts `PortalCapture::request` from an attended action. `start_frames` reads the monitor approved through that portal session over the supplied PipeWire connection. `CaptureFrames::next_frame` yields the latest packed RGBA frame for the media sender. The desktop may call `approve_input` from its local approval UI after it has put that capture on the guest’s video track. Keep the grant alive only for that guest, renew it from the host, and revoke on handoff or disconnect. `ControlGrant::closed` lets the desktop stop showing the permission as active if the capture or portal closes. Mobile taps can use the pointer events.

The backend requires ScreenCast portal version 6 or newer. Portal permission for keyboard and pointer is required to grant control. The capture accepts verified, uncropped, unrotated CPU-mappable frames. It closes the frame source if the selected PipeWire graph no longer matches or the negotiated geometry changes.

The localhost bridge sends each frame as its 32-bit sequence number, width, and height in little-endian order followed by packed RGBA pixels. It sends at most one unacknowledged frame, up to 15 frames per second. Frames are bounded to 1280×720 in landscape or 720×1280 in portrait. Resampling preserves the full monitor rectangle and absolute input still uses the original portal geometry. A local view heartbeat keeps capture alive, and a separate heartbeat renews control for the approved guest.

## Local verification

On Linux, install a C compiler, `pkg-config`, libclang, the PipeWire 1.0 development headers, PipeWire, WirePlumber, and `dbus-run-session`. Run the following from this crate’s directory.

```sh
cargo test --locked --features localhost-bridge
sh tests/smoke-pipewire.sh
```

The smoke test starts a private PipeWire graph and a recording D-Bus portal. It checks the source identity, copied pixels, coordinate conversion, and key and button release when the stream disappears. It also verifies that a rotated stream is rejected. The test producer supplies synthetic pixels and a mock portal records input calls.
