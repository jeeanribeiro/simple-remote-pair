# ScreenInvite for Android

The Android host creates a one-time ScreenInvite link for a single guest. The guest opens the same browser invite used by the desktop host. Android 8.0 or newer can host; Android 14 or newer may offer a single app for view-only sharing. Android hardware and system policy determine what can be shared. Protected or DRM content can be blank.

## Build locally

Open this directory in Android Studio with JDK 17 and Android SDK 35, or use the included wrapper, which pins Gradle 8.11.1. Set `ANDROID_HOME` to the SDK directory for command-line builds.

```sh
./gradlew assembleDebug testDebugUnitTest
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

In Windows PowerShell, run `.\gradlew.bat assembleDebug testDebugUnitTest`.

The default APK includes all four supported ABIs. For a smaller APK for one architecture, set `screenInviteAbi` to `arm64-v8a`, `armeabi-v7a`, `x86`, or `x86_64`. For example, `./gradlew assembleDebug -PscreenInviteAbi=arm64-v8a` builds for 64-bit ARM phones.

Set `-PscreenInviteOrigin=https://your-service.example` at build time to prefill a ScreenInvite Worker address. You can also type the deployed HTTPS address in the app. For internet access, the Worker must serve both `/#/invite/…` and `/api/rooms/…`. There is no built-in TURN service. Hosts may enter their own TURN URL and temporary credentials for use when a direct connection fails.

## Share a screen

1. Tap **Share screen and create link** and grant the Android notification and screen-sharing prompts.
2. Send the invitation privately using the app’s share or copy action. Wait for the guest’s name and tap **Let in**. ScreenInvite starts the WebRTC connection after you approve them.
3. Screen sharing starts in view-only mode. For optional taps, drags and scroll gestures, enable **ScreenInvite assisted gestures** in Android Accessibility settings and select the entire-screen option before starting. Once connected, tap **Allow gestures** and switch to the app you want help with.
4. Tap **Pause control** or **End session** from the ongoing notification. You can also end screen sharing from Android’s own screen-sharing controls. Locking the device or removing ScreenInvite from Recents ends the session. A new session requires fresh permission and approval.

Gestures are optional and limited to supported Android screens. The service receives the foreground app’s package name to avoid sending gestures to ScreenInvite and common Android settings or permission surfaces. It does not read the screen’s accessibility tree. Accessibility settings are local, and the host can leave the service disabled for view-only use. Some devices restrict enabling Accessibility services on sideloaded apps.

## Allow typing in one field

1. Use **Android keyboard settings** to enable **ScreenInvite assisted typing**. With an active gesture grant, focus an ordinary text field and use Android’s keyboard picker to select it.
2. On the phone, tap **Allow typing in this field**. The guest can type plain characters and Backspace. Gesture input pauses while the ScreenInvite keyboard is visible so the guest cannot operate that permission panel.
3. Use **Pause typing** or **Hide keyboard** to end text permission. **Switch keyboard** also pauses remote control and opens Android’s keyboard picker so you can return to your usual keyboard. Changing fields, hiding the keyboard, or ending or pausing the session revokes typing.

Assisted typing does not read the current field, send shortcuts or submit forms. Password fields, other editors Android marks as sensitive, and protected system apps are excluded. Some editors may restart their input connection while you type and will need a fresh approval.

When testing control with Android UI automation, connect `UiAutomation` with
[`FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`](https://developer.android.com/reference/android/app/UiAutomation#FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
so the test leaves the assistive service and the host's consent in effect.

The Worker forwards authenticated, encrypted WebRTC signaling. The invitation’s independent encryption key is carried in the URL fragment and stays out of Worker requests. The Android host tries STUN with WebRTC first. The optional TURN credentials travel inside encrypted signaling if a relay attempt becomes necessary. The screen travels over the WebRTC media connection.
