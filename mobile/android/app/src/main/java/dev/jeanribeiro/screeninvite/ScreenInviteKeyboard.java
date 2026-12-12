package dev.jeanribeiro.screeninvite;

import android.inputmethodservice.InputMethodService;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONObject;

public final class ScreenInviteKeyboard extends InputMethodService {
    private static final long GESTURE_SETTLE_MS = 400;
    private static ScreenInviteKeyboard visibleKeyboard;
    private static volatile long inputGeneration;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final RemoteTextPolicy keys = new RemoteTextPolicy();
    private boolean eligibleEditor;
    private boolean allowed;
    private long readyAt;
    private Button allow;
    private TextView status;
    private final Runnable watch = new Runnable() {
        @Override public void run() {
            if (visibleKeyboard != ScreenInviteKeyboard.this) return;
            if (allowed && !ready()) revoke();
            render();
            main.postDelayed(this, 250);
        }
    };

    static boolean visible() { return visibleKeyboard != null; }
    static boolean typingAllowed() { return visibleKeyboard != null && visibleKeyboard.allowed; }
    static long generation() { return inputGeneration; }

    static void revokeRemote() {
        if (visibleKeyboard != null) visibleKeyboard.revoke();
    }

    static void input(JSONObject event) {
        if (visibleKeyboard != null) visibleKeyboard.edit(event);
    }

    @Override public boolean onEvaluateFullscreenMode() { return false; }
    @Override public boolean onEvaluateInputViewShown() { return true; }

    @Override public View onCreateInputView() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(12 * getResources().getDisplayMetrics().density);
        panel.setPadding(padding, padding, padding, padding);
        status = new TextView(this);
        panel.addView(status);
        allow = button("Allow typing in this field", () -> {
            if (allowed) revoke();
            else if (ready()) {
                inputGeneration++;
                allowed = true;
                refreshNotice();
            }
            render();
        });
        panel.addView(allow);
        panel.addView(button("Hide keyboard", () -> {
            revoke();
            requestHideSelf(0);
        }));
        panel.addView(button("Switch keyboard", () -> {
            revoke();
            if (HostService.active != null) HostService.active.revokeControl();
            getSystemService(InputMethodManager.class).showInputMethodPicker();
        }));
        return panel;
    }

    @Override public void onStartInput(EditorInfo editor, boolean restarting) {
        super.onStartInput(editor, restarting);
        revoke();
        eligibleEditor = editor != null
            && RemoteTextPolicy.eligible(getPackageName(), editor.packageName, editor.inputType, editor.imeOptions);
    }

    @Override public void onStartInputView(EditorInfo editor, boolean restarting) {
        super.onStartInputView(editor, restarting);
        revoke();
        inputGeneration++;
        visibleKeyboard = this;
        if (Gestures.active != null) Gestures.active.release();
        readyAt = SystemClock.uptimeMillis() + GESTURE_SETTLE_MS;
        main.removeCallbacks(watch);
        watch.run();
    }

    @Override public void onFinishInputView(boolean finishingInput) {
        hidePanel();
        super.onFinishInputView(finishingInput);
    }

    @Override public void onWindowHidden() {
        hidePanel();
        super.onWindowHidden();
    }

    @Override public void onFinishInput() {
        eligibleEditor = false;
        revoke();
        super.onFinishInput();
    }

    @Override public void onDestroy() {
        hidePanel();
        super.onDestroy();
    }

    private void hidePanel() {
        revoke();
        if (visibleKeyboard == this) {
            inputGeneration++;
            visibleKeyboard = null;
        }
        main.removeCallbacks(watch);
    }

    private boolean ready() {
        HostService host = HostService.active;
        return visibleKeyboard == this && eligibleEditor && SystemClock.uptimeMillis() >= readyAt
            && host != null && host.controlEnabled() && host.canGrant() && getCurrentInputConnection() != null;
    }

    private void edit(JSONObject event) {
        if (!allowed || !ready()) return;
        if (!(event.opt("key") instanceof String key) || !(event.opt("down") instanceof Boolean pressed)) return;
        InputConnection field = getCurrentInputConnection();
        if (field == null) return;
        boolean delivered = switch (keys.edit(key, pressed)) {
            case INSERT -> field.commitText(key, 1);
            case BACKSPACE -> field.deleteSurroundingTextInCodePoints(1, 0);
            case IGNORE -> true;
        };
        if (!delivered) revoke();
    }

    private void revoke() {
        keys.reset();
        if (!allowed) return;
        inputGeneration++;
        allowed = false;
        refreshNotice();
        render();
    }

    private void refreshNotice() {
        if (HostService.active != null) HostService.active.refreshNotice();
    }

    private void render() {
        if (allow == null || status == null) return;
        allow.setText(allowed ? "Pause typing" : "Allow typing in this field");
        allow.setEnabled(allowed || ready());
        String message = allowed ? "The guest can type in this field now."
            : !eligibleEditor ? "This field does not allow assisted typing."
            : "Allow assisted typing for this field during an active ScreenInvite control session.";
        if (!status.getText().toString().equals(message)) status.setText(message);
    }

    private Button button(String label, Runnable action) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setText(label);
        button.setOnClickListener(ignored -> action.run());
        return button;
    }
}
