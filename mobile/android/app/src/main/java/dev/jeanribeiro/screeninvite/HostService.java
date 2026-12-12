package dev.jeanribeiro.screeninvite;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.media.projection.MediaProjection;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;
import org.json.JSONObject;
import org.webrtc.DefaultVideoDecoderFactory;
import org.webrtc.DefaultVideoEncoderFactory;
import org.webrtc.EglBase;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.ScreenCapturerAndroid;
import org.webrtc.SurfaceTextureHelper;
import org.webrtc.VideoCapturer;
import org.webrtc.VideoSource;
import org.webrtc.VideoTrack;

public final class HostService extends Service {
    private static final String CHANNEL = "screen-sharing";
    private static final String STOP = "screeninvite.stop";
    private static final String PAUSE = "screeninvite.pause";
    private static final int NOTICE = 1;
    static HostService active;
    static String lastEnd;
    private static boolean initialized;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final BroadcastReceiver lock = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) {
            end("Screen sharing ended when the screen locked.");
        }
    };
    private HostSession session;
    private HostSession.Settings settings;
    private PeerConnectionFactory factory;
    private EglBase egl;
    private VideoCapturer capturer;
    private SurfaceTextureHelper texture;
    private VideoSource source;
    private VideoTrack track;
    private boolean capturing;
    private boolean projectionMatchesDisplay;
    private boolean projectionVisible = true;
    private boolean closing;
    private boolean receiverRegistered;
    private int width;
    private int height;
    private String status = "Starting screen sharing…";
    private String invitation = "";
    private String waiting = "";

    static void start(Context context, HostSession.Settings settings, Intent result) {
        Intent start = new Intent(context, HostService.class).putExtra("projection", result);
        settings.write(start);
        lastEnd = null;
        context.startForegroundService(start);
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) {
            end("Session ended.");
            return START_NOT_STICKY;
        }
        if (PAUSE.equals(intent.getAction())) {
            if (session != null) session.grant(false);
            return START_NOT_STICKY;
        }
        if (active != null || closing) return START_NOT_STICKY;
        active = this;
        try {
            NotificationManager notifications = getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(new NotificationChannel(CHANNEL, "Screen sharing", NotificationManager.IMPORTANCE_LOW));
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTICE, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            } else {
                startForeground(NOTICE, notification());
            }
            if (notifications.getNotificationChannel(CHANNEL).getImportance() == NotificationManager.IMPORTANCE_NONE) {
                end("Enable ScreenInvite’s screen sharing notifications and try again.");
                return START_NOT_STICKY;
            }
            Intent projection = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableExtra("projection", Intent.class)
                : intent.getParcelableExtra("projection");
            if (projection == null) throw new IllegalStateException("Missing Android capture permission");
            settings = HostSession.Settings.read(intent);
            IntentFilter screenOff = new IntentFilter(Intent.ACTION_SCREEN_OFF);
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(lock, screenOff, RECEIVER_NOT_EXPORTED);
            else registerReceiver(lock, screenOff);
            receiverRegistered = true;
            createCapture(projection);
            session = new HostSession(this, settings, factory, track);
            session.open();
        } catch (Exception | LinkageError error) {
            end("Could not start Android screen sharing. Grant screen sharing again and check the service address.");
        }
        return START_NOT_STICKY;
    }

    private void createCapture(Intent projection) {
        if (!initialized) {
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(getApplicationContext()).createInitializationOptions());
            initialized = true;
        }
        egl = EglBase.create();
        factory = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(new DefaultVideoEncoderFactory(egl.getEglBaseContext(), true, true))
            .setVideoDecoderFactory(new DefaultVideoDecoderFactory(egl.getEglBaseContext()))
            .createPeerConnectionFactory();
        texture = SurfaceTextureHelper.create("ScreenInvite video", egl.getEglBaseContext());
        source = factory.createVideoSource(true);
        track = factory.createVideoTrack("screeninvite", source);
        capturer = new ScreenCapturerAndroid(projection, new MediaProjection.Callback() {
            @Override public void onStop() { main.post(() -> end("Android stopped sharing the screen.")); }
            @Override public void onCapturedContentResize(int newWidth, int newHeight) {
                main.post(() -> resize(newWidth, newHeight));
            }
            @Override public void onCapturedContentVisibilityChanged(boolean visible) {
                main.post(() -> {
                    projectionVisible = visible;
                    if (!visible) revokeControl();
                });
            }
        });
        capturer.initialize(texture, getApplicationContext(), source.getCapturerObserver());
        Rect display = displayBounds();
        width = display.width();
        height = display.height();
        projectionMatchesDisplay = Build.VERSION.SDK_INT < 34;
        setEncoderResolution(width, height);
        capturing = true;
        capturer.startCapture(width, height, 30);
    }

    private void setEncoderResolution(int sourceWidth, int sourceHeight) {
        double scale = Math.min(1.0, 1920.0 / Math.max(sourceWidth, sourceHeight));
        int outputWidth = Math.max(2, (int) (sourceWidth * scale) / 2 * 2);
        int outputHeight = Math.max(2, (int) (sourceHeight * scale) / 2 * 2);
        source.adaptOutputFormat(outputWidth, outputHeight, 30);
    }

    private void resize(int newWidth, int newHeight) {
        if (closing || !capturing || newWidth <= 0 || newHeight <= 0) return;
        Rect display = displayBounds();
        projectionMatchesDisplay = newWidth == display.width() && newHeight == display.height();
        if (newWidth == width && newHeight == height) return;
        if (session != null) session.grant(false);
        width = newWidth;
        height = newHeight;
        try {
            setEncoderResolution(width, height);
            capturer.changeCaptureFormat(width, height, 30);
        } catch (RuntimeException error) {
            end("Screen size changed and sharing could not continue.");
        }
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (Build.VERSION.SDK_INT < 34) {
            Rect display = displayBounds();
            resize(display.width(), display.height());
        }
    }

    Rect displayBounds() {
        if (Build.VERSION.SDK_INT >= 30) {
            try { return getSystemService(WindowManager.class).getMaximumWindowMetrics().getBounds(); }
            catch (UnsupportedOperationException ignored) { }
        }
        Display display = getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        DisplayMetrics metrics = new DisplayMetrics();
        if (display != null) display.getRealMetrics(metrics);
        return new Rect(0, 0, metrics.widthPixels, metrics.heightPixels);
    }

    private Notification notification() {
        int pendingFlags = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent open = PendingIntent.getActivity(this, 0,
            new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), pendingFlags);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, HostService.class).setAction(STOP), pendingFlags);
        PendingIntent pause = PendingIntent.getService(this, 2, new Intent(this, HostService.class).setAction(PAUSE), pendingFlags);
        Notification.Builder notice = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setContentTitle(ScreenInviteKeyboard.typingAllowed() ? "Screen sharing and assisted typing active"
                : controlEnabled() ? "Screen sharing and remote gestures active" : "Screen sharing active")
            .setContentText(status)
            .setContentIntent(open)
            .setDeleteIntent(stop)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOngoing(true)
            .setShowWhen(false)
            .addAction(new Notification.Action.Builder(null, "End session", stop).build());
        if (controlEnabled()) notice.addAction(new Notification.Action.Builder(null, "Pause control", pause).build());
        if (Build.VERSION.SDK_INT >= 31) notice.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return notice.build();
    }

    void refreshNotice() {
        if (!closing && active == this) getSystemService(NotificationManager.class).notify(NOTICE, notification());
    }

    String status() { return status; }
    String invitation() { return invitation; }
    String waitingGuest() { return waiting; }
    boolean controlEnabled() { return session != null && session.controlling(); }
    boolean canGrant() { return session != null && session.canGrant(); }
    boolean gesturesOpted() { return settings != null && settings.assist() && !closing; }

    boolean gesturesReady() {
        if (!gesturesOpted() || !projectionMatchesDisplay || !projectionVisible || Gestures.active == null) return false;
        Rect display = displayBounds();
        return width == display.width() && height == display.height()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked()
            && notificationsEnabled();
    }

    boolean notificationsEnabled() {
        NotificationManager notifications = getSystemService(NotificationManager.class);
        NotificationChannel channel = notifications.getNotificationChannel(CHANNEL);
        return notifications.areNotificationsEnabled() && channel != null && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    void input(JSONObject event, long keyboardGeneration) {
        if (!controlEnabled() || !gesturesReady() || keyboardGeneration != ScreenInviteKeyboard.generation()) return;
        if ("key".equals(event.optString("k"))) {
            ScreenInviteKeyboard.input(event);
            return;
        }
        Gestures gestures = Gestures.active;
        if (!ScreenInviteKeyboard.visible() && gestures != null) gestures.input(event, displayBounds());
    }

    String controlStatus() {
        if (controlEnabled()) return "Gestures allowed. For typing, select the ScreenInvite keyboard and allow typing in the focused field.";
        if (settings == null || !settings.assist()) return "View-only session.";
        if (Gestures.active == null) return "View-only. Enable ScreenInvite assisted gestures in Android Accessibility settings before granting control.";
        if (!projectionMatchesDisplay) return "View-only. Android has not confirmed an entire-screen capture.";
        return "View-only until you allow gestures. You can pause from the notification.";
    }

    void status(String next) { status = next; refreshNotice(); }
    void invitation(String url) { invitation = url; }
    void waiting(String name) { waiting = name; }
    void accept() { if (session != null) session.accept(); }
    void decline() { if (session != null) session.decline(); }
    void toggleControl() { if (session != null) session.grant(!session.controlling()); }
    void revokeControl() { if (session != null) session.grant(false); }

    void end(String reason) {
        if (closing) return;
        closing = true;
        lastEnd = reason;
        if (active == this) active = null;
        if (Gestures.active != null) Gestures.active.reset();
        release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        if (!closing) end("Screen sharing ended.");
        super.onDestroy();
    }

    private void release() {
        if (session != null) session.close();
        if (capturer != null && capturing) {
            try { capturer.stopCapture(); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
            catch (RuntimeException ignored) { }
        }
        if (capturer != null) capturer.dispose();
        if (track != null) track.dispose();
        if (source != null) source.dispose();
        if (texture != null) texture.dispose();
        if (factory != null) factory.dispose();
        if (egl != null) egl.release();
        if (receiverRegistered) unregisterReceiver(lock);
    }
}
