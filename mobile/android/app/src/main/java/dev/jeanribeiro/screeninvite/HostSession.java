package dev.jeanribeiro.screeninvite;

import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.webrtc.DataChannel;
import org.webrtc.IceCandidate;
import org.webrtc.MediaConstraints;
import org.webrtc.MediaStream;
import org.webrtc.PeerConnection;
import org.webrtc.PeerConnectionFactory;
import org.webrtc.SdpObserver;
import org.webrtc.SessionDescription;
import org.webrtc.VideoTrack;

final class HostSession {
    private static final long CONNECT_TIMEOUT = 8_000;
    private static final long DISCONNECT_TIMEOUT = 3_000;
    private static final int MAX_ATTEMPTS = 6;
    // The browser text form sends up to 24 characters, including modifier keyframes.
    private static final int MAX_PENDING_INPUTS = 128;
    private static final OkHttpClient HTTP = new OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build();

    record Settings(String origin, Relay relay, boolean assist) {
        static Settings from(String value, String urls, String user, String password, boolean assist) {
            HttpUrl service = HttpUrl.parse(value.trim());
            if (service == null || !service.isHttps() || !service.encodedPath().equals("/") || service.query() != null
                || service.fragment() != null || !service.username().isEmpty() || !service.password().isEmpty()) {
                throw new IllegalArgumentException("Enter the HTTPS origin of your ScreenInvite service.");
            }
            String origin = service.toString();
            return new Settings(origin.substring(0, origin.length() - 1), Relay.from(urls, user, password), assist);
        }

        void write(Intent intent) {
            intent.putExtra("origin", origin).putExtra("assist", assist);
            if (relay != null) intent.putExtra("relayUrls", relay.urls.toArray(new String[0]))
                .putExtra("relayUser", relay.username).putExtra("relayPassword", relay.password);
        }

        static Settings read(Intent intent) {
            String[] urls = intent.getStringArrayExtra("relayUrls");
            return from(intent.getStringExtra("origin"), urls == null ? "" : String.join(" ", urls),
                intent.getStringExtra("relayUser"), intent.getStringExtra("relayPassword"), intent.getBooleanExtra("assist", false));
        }
    }

    record Relay(List<String> urls, String username, String password) {
        static Relay from(String value, String user, String password) {
            value = value.trim();
            user = user == null ? "" : user;
            password = password == null ? "" : password;
            if (value.isEmpty() && user.isEmpty() && password.isEmpty()) return null;
            List<String> urls = Arrays.asList(value.split("[\\s,]+"));
            if (urls.size() > 4 || user.trim().isEmpty() || password.isEmpty() || user.length() > 512 || password.length() > 512
                || urls.stream().anyMatch(url -> !url.matches("(?i)turns?:[^\\s/?#@]+(?:\\?transport=(?:udp|tcp))?"))) {
                throw new IllegalArgumentException("Enter valid TURN URLs, a username and a temporary password.");
            }
            return new Relay(urls, user, password);
        }

        PeerConnection.IceServer server() {
            return PeerConnection.IceServer.builder(urls).setUsername(username).setPassword(password).createIceServer();
        }

        JSONObject signal() {
            return json("urls", new JSONArray(urls), "username", username, "credential", password);
        }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final HostService host;
    private final Settings settings;
    private final PeerConnectionFactory factory;
    private final VideoTrack track;
    private final RoomCipher.Invitation invitation;
    private final RoomCipher cipher;
    private final Runnable connectTimeout = () -> end("The signaling service did not respond.");
    private final Runnable deadline = () -> end("The two-hour session limit was reached.");
    private final Runnable controlWatch = new Runnable() {
        @Override public void run() {
            if (!host.notificationsEnabled()) {
                end("Screen sharing ended because the ScreenInvite notification was disabled.");
                return;
            }
            if (controlling && !canGrant()) grant(false);
            if (!closed) main.postDelayed(this, 500);
        }
    };
    private final Runnable ping = new Runnable() {
        @Override public void run() {
            if (closed) return;
            send(json("t", "ping"));
            main.postDelayed(this, 40_000);
        }
    };
    private WebSocket socket;
    private Attempt current;
    private boolean closed;
    private boolean admitted;
    private boolean consent;
    private boolean waiting;
    private volatile boolean controlling;
    private volatile long inputGeneration;

    HostSession(HostService host, Settings settings, PeerConnectionFactory factory, VideoTrack track) throws GeneralSecurityException {
        this.host = host;
        this.settings = settings;
        this.factory = factory;
        this.track = track;
        invitation = RoomCipher.invite();
        cipher = new RoomCipher(invitation);
    }

    void open() {
        Request request = new Request.Builder().url(settings.origin + "/api/rooms/" + invitation.room())
            .header("Origin", settings.origin).build();
        socket = HTTP.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket webSocket, Response response) {
                main.post(() -> {
                    if (closed) return;
                    send(json("t", "host", "token", invitation.token(), "invite", invitation.invite()));
                    main.postDelayed(ping, 40_000);
                });
            }

            @Override public void onMessage(WebSocket webSocket, String text) { main.post(() -> receive(text)); }

            @Override public void onClosing(WebSocket webSocket, int code, String reason) { connectionClosed(); }
            @Override public void onFailure(WebSocket webSocket, Throwable cause, Response response) { connectionClosed(); }
        });
        main.postDelayed(connectTimeout, CONNECT_TIMEOUT);
        main.postDelayed(deadline, 2 * 60 * 60_000);
        main.postDelayed(controlWatch, 500);
    }

    private void connectionClosed() {
        main.post(() -> end("The signaling connection closed. Start a new session to try again."));
    }

    void accept() {
        if (!waiting || closed) return;
        waiting = false;
        consent = true;
        host.waiting("");
        send(json("t", "accept"));
    }

    void decline() {
        if (!waiting || closed) return;
        send(json("t", "reject"));
        end("Invitation declined. Start a new session to make another invite.");
    }

    private void receive(String text) {
        if (closed || text.length() > 100_000) return;
        try {
            JSONObject packet = new JSONObject(text);
            switch (packet.optString("t")) {
                case "ready" -> {
                    main.removeCallbacks(connectTimeout);
                    if (!admitted) {
                        host.invitation(invitation.link(settings.origin));
                        host.status("Waiting for a guest.");
                    }
                }
                case "join-request" -> {
                    if (!consent && !waiting) {
                        waiting = true;
                        host.waiting(packet.optString("name", "Guest"));
                    }
                }
                case "admitted" -> {
                    if (!admitted && consent) {
                        admitted = true;
                        host.invitation("");
                        begin(1, false);
                    }
                }
                case "signal" -> {
                    if (admitted) {
                        JSONObject signal = new JSONObject(cipher.open(packet.getJSONObject("data").getString("box")));
                        if (current != null && signal.optInt("attempt") == current.number) current.signal(signal);
                    }
                }
                case "peer-left" -> end("The guest left the session.");
                case "error" -> end("The signaling service could not start this session. Try a fresh invitation.");
                default -> { }
            }
        } catch (GeneralSecurityException | JSONException | RuntimeException error) {
            end("The connection could not be verified. Start a new session and send a fresh invite.");
        }
    }

    private void begin(int number, boolean viaRelay) {
        grant(false);
        if (current != null) current.close();
        host.status(viaRelay ? "Trying the configured relay…" : "Trying a direct connection…");
        current = new Attempt(number, viaRelay);
        current.start();
    }

    boolean controlling() { return controlling; }

    boolean canGrant() {
        return !closed && current != null && current.connected() && current.channel != null
            && current.channel.state() == DataChannel.State.OPEN && host.gesturesReady();
    }

    void grant(boolean enabled) {
        boolean allowed = enabled && canGrant();
        if (!allowed) releaseInput();
        if (controlling == allowed) return;
        inputGeneration++;
        controlling = allowed;
        if (current != null && current.channel != null && current.channel.state() == DataChannel.State.OPEN) {
            byte[] bytes = json("t", "control", "enabled", controlling).toString().getBytes(StandardCharsets.UTF_8);
            current.channel.send(new DataChannel.Buffer(ByteBuffer.wrap(bytes), false));
        }
        host.refreshNotice();
    }

    private void releaseInput() {
        if (Gestures.active != null) Gestures.active.release();
        ScreenInviteKeyboard.revokeRemote();
    }

    void close() {
        if (closed) return;
        grant(false);
        closed = true;
        main.removeCallbacksAndMessages(null);
        if (current != null) current.close();
        current = null;
        if (socket != null) socket.close(1000, null);
    }

    private void end(String message) { if (!closed) host.end(message); }

    private void send(JSONObject packet) {
        if (!closed && socket != null && !socket.send(packet.toString())) connectionClosed();
    }

    private void sendSignal(JSONObject signal) {
        if (closed) return;
        try {
            send(json("t", "signal", "data", json("box", cipher.seal(signal.toString()))));
        } catch (GeneralSecurityException error) {
            end("Could not encrypt session signaling.");
        }
    }

    private final class Attempt implements PeerConnection.Observer, DataChannel.Observer {
        private final int number;
        private final boolean viaRelay;
        private final Runnable timeout = this::retry;
        private final List<IceCandidate> local = new ArrayList<>();
        private final List<IceCandidate> remote = new ArrayList<>();
        private final AtomicInteger queuedInputs = new AtomicInteger();
        private final AtomicBoolean releaseQueued = new AtomicBoolean();
        private PeerConnection peer;
        private DataChannel channel;
        private boolean announced;
        private boolean answered;
        private boolean hasConnected;

        Attempt(int number, boolean viaRelay) { this.number = number; this.viaRelay = viaRelay; }

        void start() {
            PeerConnection.IceServer server = viaRelay ? settings.relay.server()
                : PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer();
            PeerConnection.RTCConfiguration configuration = new PeerConnection.RTCConfiguration(Collections.singletonList(server));
            configuration.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN;
            configuration.iceTransportsType = viaRelay ? PeerConnection.IceTransportsType.RELAY : PeerConnection.IceTransportsType.ALL;
            peer = factory.createPeerConnection(configuration, this);
            if (peer == null) throw new IllegalStateException("Could not create a WebRTC peer");
            peer.addTrack(track, Collections.singletonList("screeninvite"));
            channel = peer.createDataChannel("screeninvite-control", new DataChannel.Init());
            if (channel == null) throw new IllegalStateException("Could not create the control channel");
            channel.registerObserver(this);
            main.postDelayed(timeout, CONNECT_TIMEOUT);
            peer.createOffer(new Sdp() {
                @Override public void onCreateSuccess(SessionDescription offer) {
                    post(() -> peer.setLocalDescription(new Sdp() {
                        @Override public void onSetSuccess() { post(() -> announce(offer)); }
                    }, offer));
                }
            }, new MediaConstraints());
        }

        boolean connected() { return peer != null && peer.connectionState() == PeerConnection.PeerConnectionState.CONNECTED; }

        void announce(SessionDescription offer) {
            JSONObject signal = json("kind", "offer", "attempt", number,
                "description", json("type", "offer", "sdp", offer.description));
            if (viaRelay) put(signal, "relay", settings.relay.signal());
            sendSignal(signal);
            announced = true;
            for (IceCandidate candidate : local) sendCandidate(candidate);
            local.clear();
        }

        void signal(JSONObject signal) throws JSONException {
            switch (signal.optString("kind")) {
                case "candidate" -> {
                    JSONObject candidate = signal.getJSONObject("candidate");
                    int index = candidate.optInt("sdpMLineIndex", -1);
                    if (index < 0 || index > 8) return;
                    IceCandidate ice = new IceCandidate(candidate.optString("sdpMid", ""), index, candidate.getString("candidate"));
                    if (answered) peer.addIceCandidate(ice);
                    else if (remote.size() < 64) remote.add(ice);
                }
                case "answer" -> {
                    JSONObject description = signal.getJSONObject("description");
                    if (peer.signalingState() != PeerConnection.SignalingState.HAVE_LOCAL_OFFER || !"answer".equals(description.optString("type"))) return;
                    SessionDescription answer = new SessionDescription(SessionDescription.Type.ANSWER, description.getString("sdp"));
                    peer.setRemoteDescription(new Sdp() {
                        @Override public void onSetSuccess() {
                            post(() -> {
                                answered = true;
                                for (IceCandidate candidate : remote) peer.addIceCandidate(candidate);
                                remote.clear();
                            });
                        }
                    }, answer);
                }
                case "retry" -> retry();
                default -> { }
            }
        }

        private void sendCandidate(IceCandidate candidate) {
            sendSignal(json("kind", "candidate", "attempt", number, "candidate", json(
                "candidate", candidate.sdp, "sdpMid", candidate.sdpMid, "sdpMLineIndex", candidate.sdpMLineIndex)));
        }

        @Override public void onIceCandidate(IceCandidate candidate) {
            post(() -> {
                if (announced) sendCandidate(candidate);
                else if (local.size() < 64) local.add(candidate);
            });
        }

        @Override public void onConnectionChange(PeerConnection.PeerConnectionState state) {
            post(() -> {
                if (state == PeerConnection.PeerConnectionState.CONNECTED) {
                    hasConnected = true;
                    main.removeCallbacks(timeout);
                    host.status(viaRelay ? "Connected via relay" : "Connected directly");
                } else if (state == PeerConnection.PeerConnectionState.DISCONNECTED) {
                    grant(false);
                    host.status("Connection interrupted. Control paused.");
                    main.removeCallbacks(timeout);
                    main.postDelayed(timeout, DISCONNECT_TIMEOUT);
                } else if (state == PeerConnection.PeerConnectionState.FAILED) retry();
            });
        }

        void retry() {
            if (closed || current != this || connected()) return;
            if (number < MAX_ATTEMPTS && (hasConnected || (!viaRelay && settings.relay != null))) {
                try { begin(number + 1, !hasConnected); }
                catch (RuntimeException error) { end("Could not recover the WebRTC connection."); }
                return;
            }
            String message = viaRelay ? "The configured relay was unreachable." : "A direct connection was unavailable. Try the same network, a private VPN, or a configured relay.";
            sendSignal(json("kind", "end", "message", message));
            end(message);
        }

        @Override public void onStateChange() {
            post(() -> {
                if (channel.state() != DataChannel.State.OPEN) grant(false);
            });
        }

        @Override public void onMessage(DataChannel.Buffer message) {
            long generation = inputGeneration;
            long keyboardGeneration = ScreenInviteKeyboard.generation();
            if (!controlling || message.binary || message.data.remaining() > 1024) return;
            byte[] bytes = new byte[message.data.remaining()];
            message.data.get(bytes);
            JSONObject frame;
            try { frame = new JSONObject(new String(bytes, StandardCharsets.UTF_8)); }
            catch (JSONException ignored) { return; }
            String type = frame.optString("t");
            if ("release".equals(type)) {
                if (releaseQueued.compareAndSet(false, true)) main.post(() -> {
                    releaseQueued.set(false);
                    if (acceptsInput(generation)) releaseInput();
                });
                return;
            }
            if (!"input".equals(type)) return;
            JSONObject event = frame.optJSONObject("ev");
            if (event == null) return;
            if (queuedInputs.getAndIncrement() >= MAX_PENDING_INPUTS) {
                queuedInputs.decrementAndGet();
                return;
            }
            main.post(() -> {
                queuedInputs.decrementAndGet();
                if (acceptsInput(generation)) host.input(event, keyboardGeneration);
            });
        }

        private boolean acceptsInput(long generation) {
            return !closed && current == this && generation == inputGeneration && controlling && canGrant();
        }

        private void post(Runnable action) {
            main.post(() -> { if (!closed && current == this && peer != null) action.run(); });
        }

        void close() {
            main.removeCallbacks(timeout);
            if (channel != null) {
                channel.unregisterObserver();
                channel.close();
                channel.dispose();
                channel = null;
            }
            if (peer != null) {
                peer.close();
                peer.dispose();
                peer = null;
            }
        }

        @Override public void onBufferedAmountChange(long previousAmount) { }
        @Override public void onSignalingChange(PeerConnection.SignalingState state) { }
        @Override public void onIceConnectionChange(PeerConnection.IceConnectionState state) { }
        @Override public void onIceConnectionReceivingChange(boolean receiving) { }
        @Override public void onIceGatheringChange(PeerConnection.IceGatheringState state) { }
        @Override public void onIceCandidatesRemoved(IceCandidate[] candidates) { }
        @Override public void onAddStream(MediaStream stream) { }
        @Override public void onRemoveStream(MediaStream stream) { }
        @Override public void onDataChannel(DataChannel dataChannel) { dataChannel.dispose(); }
        @Override public void onRenegotiationNeeded() { }

        private abstract class Sdp implements SdpObserver {
            @Override public void onCreateSuccess(SessionDescription description) { }
            @Override public void onSetSuccess() { }
            @Override public void onCreateFailure(String error) { post(Attempt.this::retry); }
            @Override public void onSetFailure(String error) { post(Attempt.this::retry); }
        }
    }

    private static JSONObject json(Object... pairs) {
        JSONObject result = new JSONObject();
        for (int i = 0; i < pairs.length; i += 2) put(result, (String) pairs[i], pairs[i + 1]);
        return result;
    }

    private static void put(JSONObject result, String name, Object value) {
        try { result.put(name, value); }
        catch (JSONException error) { throw new IllegalArgumentException(error); }
    }
}
