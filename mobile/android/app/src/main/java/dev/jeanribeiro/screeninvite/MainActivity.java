package dev.jeanribeiro.screeninvite;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

public final class MainActivity extends Activity {
    private static final int SCREEN = 1;
    private static final int NOTIFICATIONS = 2;
    static boolean visible;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable refresh = new Runnable() {
        @Override public void run() {
            render();
            main.postDelayed(this, 250);
        }
    };
    private LinearLayout setup;
    private LinearLayout session;
    private EditText origin;
    private EditText relayUrls;
    private EditText relayUser;
    private EditText relayPassword;
    private CheckBox assist;
    private TextView setupStatus;
    private TextView status;
    private TextView invite;
    private TextView guest;
    private TextView controlStatus;
    private Button shareInvite;
    private Button copyInvite;
    private Button accept;
    private Button decline;
    private Button control;
    private HostSession.Settings pending;

    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        int padding = Math.round(24 * getResources().getDisplayMetrics().density);
        ScrollView scroll = new ScrollView(this);
        LinearLayout content = stack();
        content.setPadding(padding, padding, padding, padding);
        if (Build.VERSION.SDK_INT >= 35) {
            content.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets safe = insets.getInsets(android.view.WindowInsets.Type.systemBars());
                view.setPadding(padding + safe.left, padding + safe.top, padding + safe.right, padding + safe.bottom);
                return insets;
            });
        }
        scroll.addView(content);
        setContentView(scroll);

        TextView title = label(content, "ScreenInvite");
        title.setTextSize(30);
        label(content, "Share your Android screen with one person. They join from a browser.");
        setup = stack();
        content.addView(setup);
        origin = field(setup, "ScreenInvite HTTPS service", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        origin.setText(BuildConfig.SCREENINVITE_ORIGIN);
        assist = new CheckBox(this);
        assist.setText("Share my entire screen with the option to allow taps and swipes");
        setup.addView(assist);
        label(setup, "View-only sharing lets you choose a single app where Android supports it. For gestures, Android must share the entire default screen and you must approve control after the guest connects.");
        button(setup, "Android accessibility settings", () -> startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        button(setup, "Android keyboard settings", () -> startActivity(new Intent(Settings.ACTION_INPUT_METHOD_SETTINGS)));

        LinearLayout relayFields = stack();
        relayFields.setVisibility(View.GONE);
        button(setup, "TURN relay settings (optional)", () -> show(relayFields, relayFields.getVisibility() != View.VISIBLE));
        setup.addView(relayFields);
        relayUrls = field(relayFields, "TURN URLs", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        relayUser = field(relayFields, "Temporary username", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        relayPassword = field(relayFields, "Temporary password", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        button(setup, "Share screen and create link", this::prepare);
        setupStatus = label(setup, "If you received an invitation, open it in your browser.");

        session = stack();
        content.addView(session);
        status = label(session, "Starting screen sharing…");
        invite = label(session, "");
        invite.setTextIsSelectable(true);
        shareInvite = button(session, "Share invitation", () -> {
            String link = invite.getText().toString();
            if (link.isEmpty()) return;
            Intent share = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link);
            startActivity(Intent.createChooser(share, "Send your private invitation"));
        });
        copyInvite = button(session, "Copy invitation", () -> {
            String link = invite.getText().toString();
            if (!link.isEmpty()) {
                ClipData clip = ClipData.newPlainText("ScreenInvite invitation", link);
                android.os.PersistableBundle extras = new android.os.PersistableBundle();
                extras.putBoolean("android.content.extra.IS_SENSITIVE", true);
                clip.getDescription().setExtras(extras);
                getSystemService(ClipboardManager.class).setPrimaryClip(clip);
            }
        });
        guest = label(session, "");
        accept = button(session, "Let in", () -> { if (HostService.active != null) HostService.active.accept(); });
        decline = button(session, "Decline", () -> { if (HostService.active != null) HostService.active.decline(); });
        controlStatus = label(session, "");
        control = button(session, "Allow gestures", () -> {
            if (HostService.active != null) HostService.active.toggleControl();
            render();
        });
        button(session, "End session", () -> { if (HostService.active != null) HostService.active.end("Session ended."); });
        render();
    }

    @Override protected void onResume() {
        super.onResume();
        visible = true;
        refresh.run();
    }

    @Override protected void onPause() {
        visible = false;
        main.removeCallbacks(refresh);
        super.onPause();
    }

    private void prepare() {
        if (pending != null || HostService.active != null) return;
        HostService.lastEnd = null;
        try {
            pending = HostSession.Settings.from(origin.getText().toString(), relayUrls.getText().toString(),
                relayUser.getText().toString(), relayPassword.getText().toString(), assist.isChecked());
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATIONS);
                return;
            }
            requestProjection();
        } catch (IllegalArgumentException error) {
            setupStatus.setText(error.getMessage());
        }
    }

    private void requestProjection() {
        if (!getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            setupStatus.setText("Allow ScreenInvite notifications so you can always see and end screen sharing.");
            pending = null;
            return;
        }
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        Intent request = Build.VERSION.SDK_INT >= 34 && pending != null && pending.assist()
            ? manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
            : manager.createScreenCaptureIntent();
        startActivityForResult(request, SCREEN);
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != NOTIFICATIONS || pending == null) return;
        requestProjection();
    }

    @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != SCREEN) return;
        HostSession.Settings settings = pending;
        pending = null;
        if (resultCode != RESULT_OK || data == null || settings == null) {
            setupStatus.setText("Screen sharing was canceled.");
            return;
        }
        relayPassword.setText("");
        HostService.start(this, settings, data);
    }

    private void render() {
        HostService host = HostService.active;
        show(setup, host == null);
        show(session, host != null);
        if (host == null) {
            if (HostService.lastEnd != null) setupStatus.setText(HostService.lastEnd);
            return;
        }
        if (!status.getText().toString().equals(host.status())) status.setText(host.status());
        String link = host.invitation();
        if (!invite.getText().toString().equals(link)) invite.setText(link);
        show(invite, !link.isEmpty());
        show(shareInvite, !link.isEmpty());
        show(copyInvite, !link.isEmpty());
        String waiting = host.waitingGuest();
        guest.setText(waiting.isEmpty() ? "" : waiting + " wants to join.");
        show(guest, !waiting.isEmpty());
        show(accept, !waiting.isEmpty());
        show(decline, !waiting.isEmpty());
        controlStatus.setText(host.controlStatus());
        show(control, host.canGrant() || host.controlEnabled());
        control.setText(host.controlEnabled() ? "Pause control" : "Allow gestures");
    }

    private LinearLayout stack() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        return layout;
    }

    private TextView label(LinearLayout parent, String text) {
        TextView field = new TextView(this);
        field.setText(text);
        field.setTextSize(16);
        parent.addView(field);
        return field;
    }

    private EditText field(LinearLayout parent, String name, int inputType) {
        EditText field = new EditText(this);
        field.setId(View.generateViewId());
        field.setSaveEnabled(false);
        field.setInputType(inputType);
        field.setSingleLine(true);
        label(parent, name).setLabelFor(field.getId());
        parent.addView(field);
        return field;
    }

    private Button button(LinearLayout parent, String text, Runnable click) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setText(text);
        button.setOnClickListener(ignored -> click.run());
        parent.addView(button);
        return button;
    }

    private static void show(View view, boolean value) {
        view.setVisibility(value ? View.VISIBLE : View.GONE);
    }
}
