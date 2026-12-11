# ScreenInvite for iOS and iPadOS

Share an iPhone or iPad screen with one invited viewer. First select the display in the iOS screen-sharing picker. Copy the one-time invite, then allow the guest to view. Press **Stop sharing** in the app or use the system screen-sharing controls to end the session. The host sends video only.

## Build on a Mac

1. Install Xcode 27 with the iOS 27 SDK and install XcodeGen. The deployment target is iOS and iPadOS 27.
2. Set `SCREENINVITE_BUNDLE_ID` in `project.yml` if your team uses a different bundle ID.
3. From this directory, generate and open the project.

   ```sh
   xcodegen generate
   open ScreenInvite.xcodeproj
   ```

4. Select your Apple signing team, then install the `ScreenInvite` scheme on an iPhone or iPad.
5. Enter the HTTPS origin of a deployed ScreenInvite Worker. Start sharing and open the invite in a desktop or mobile browser on a second device. Approve the guest from the host app.

The `ScreenInvite` scheme includes tests for signaling packet compatibility and server settings. Verify capture on a physical device, including switching apps, rotating the display, stopping with the system controls, locking the device, denying or disconnecting a viewer, and connecting across different networks with and without an optional TURN server.

## Capture and connection

The app uses the ScreenCaptureKit system picker with one full display as the capture source. The project declares Apple's `screen-capture` background mode so sharing can continue while the host switches to another app. Locking the device ends the session. See [Apple's guide to capturing screen content on iOS](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-on-ios).

A locally approved guest receives video over a send-only WebRTC connection. The host first tries a direct path using STUN. It tries the optional host-provided TURN server if that path fails. The invite carries the signaling key in its URL fragment. The Worker routes encrypted SDP and ICE messages.
