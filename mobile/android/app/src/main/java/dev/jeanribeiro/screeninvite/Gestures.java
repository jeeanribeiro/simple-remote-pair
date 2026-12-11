package dev.jeanribeiro.screeninvite;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.Intent;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityEvent;
import org.json.JSONObject;

public final class Gestures extends AccessibilityService {
    static Gestures active;
    private Path path;
    private boolean dispatching;
    private long downAt;
    private long lastDispatch;
    private int points;
    private float x = .5f;
    private float y = .5f;
    private boolean protectedWindow = true;
    private String foregroundPackage = "";

    @Override protected void onServiceConnected() { active = this; }

    @Override public void onAccessibilityEvent(AccessibilityEvent event) {
        HostService host = HostService.active;
        if (host == null || !host.gesturesOpted()) return;
        CharSequence source = event.getPackageName();
        if (source == null) {
            reset();
            return;
        }
        String name = source.toString();
        if (!name.equals(foregroundPackage)) release();
        foregroundPackage = name;
        protectedWindow = name.equals(getPackageName()) || name.equals("android") || name.equals("com.android.systemui")
            || name.endsWith(".settings") || name.endsWith(".permissioncontroller") || name.endsWith(".packageinstaller");
        if (protectedWindow) release();
    }

    @Override public void onInterrupt() { revoke(); }

    @Override public boolean onUnbind(Intent intent) {
        if (active == this) active = null;
        revoke();
        return super.onUnbind(intent);
    }

    @Override public void onDestroy() {
        if (active == this) active = null;
        revoke();
        super.onDestroy();
    }

    private void revoke() {
        release();
        if (HostService.active != null) HostService.active.revokeControl();
    }

    void release() {
        path = null;
        downAt = 0;
        points = 0;
    }

    void reset() {
        protectedWindow = true;
        foregroundPackage = "";
        release();
    }

    void input(JSONObject event, Rect screen) {
        if (MainActivity.visible || protectedWindow || screen.width() < 2 || screen.height() < 2) {
            release();
            return;
        }
        long now = SystemClock.uptimeMillis();
        if (path != null && now - downAt > 1_500) release();
        switch (event.optString("k")) {
            case "down" -> {
                if (event.optInt("button", -1) != 0 || !position(event)) return;
                path = new Path();
                path.moveTo(pixel(x, screen.width()), pixel(y, screen.height()));
                downAt = now;
                points = 1;
            }
            case "move" -> {
                if (position(event) && path != null && points < 32) {
                    path.lineTo(pixel(x, screen.width()), pixel(y, screen.height()));
                    points++;
                }
            }
            case "up" -> {
                if (event.optInt("button", -1) != 0 || path == null) return;
                Path completed = path;
                long duration = points == 1 ? 55 : Math.max(80, Math.min(350, now - downAt));
                release();
                dispatch(completed, duration);
            }
            case "wheel" -> {
                if (path != null) return;
                double dx = event.optDouble("dx", 0);
                double dy = event.optDouble("dy", 0);
                if (!Double.isFinite(dx) || !Double.isFinite(dy) || Math.abs(dy) < 1 && Math.abs(dx) < 1) return;
                float fromX = Math.min(.85f, Math.max(.15f, x));
                float fromY = Math.min(.85f, Math.max(.15f, y));
                float toX = clamp(fromX - Math.max(-.3, Math.min(.3, dx / 500)));
                float toY = clamp(fromY - Math.max(-.3, Math.min(.3, dy / 500)));
                Path swipe = new Path();
                swipe.moveTo(pixel(fromX, screen.width()), pixel(fromY, screen.height()));
                swipe.lineTo(pixel(toX, screen.width()), pixel(toY, screen.height()));
                dispatch(swipe, 140);
            }
            default -> { }
        }
    }

    private boolean position(JSONObject event) {
        double nextX = event.optDouble("x", Double.NaN);
        double nextY = event.optDouble("y", Double.NaN);
        if (!(event.opt("x") instanceof Number) || !(event.opt("y") instanceof Number)
            || !(nextX >= 0 && nextX <= 1 && nextY >= 0 && nextY <= 1)) return false;
        x = (float) nextX;
        y = (float) nextY;
        return true;
    }

    private void dispatch(Path gesture, long duration) {
        long now = SystemClock.uptimeMillis();
        if (dispatching || now - lastDispatch < 80) return;
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(gesture, 0, duration);
        dispatching = dispatchGesture(new GestureDescription.Builder().addStroke(stroke).build(), new GestureResultCallback() {
            @Override public void onCompleted(GestureDescription completed) { dispatching = false; }
            @Override public void onCancelled(GestureDescription cancelled) { dispatching = false; }
        }, null);
        if (dispatching) lastDispatch = now;
    }

    private static float clamp(double coordinate) { return (float) Math.max(.04, Math.min(.96, coordinate)); }
    private static float pixel(float coordinate, int extent) { return coordinate * (extent - 1); }
}
