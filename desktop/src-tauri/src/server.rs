//! Axum HTTP + WebSocket server. Serves the embedded web client and runs the
//! session hub, exactly like the Node server but in-process with the desktop app.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    body::Body,
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, DefaultBodyLimit, State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use rust_embed::RustEmbed;
use tokio::sync::mpsc;

use crate::device_store;
use crate::hub::{parse_close_sentinel, ConnId, Hub};
use crate::injector::Injector;
use crate::online_control;
use crate::protocol::WS_PATH;

/// The built web client (`dist/client`) baked into the binary at compile time.
#[derive(RustEmbed)]
#[folder = "../../dist/client"]
struct WebAssets;

#[derive(Clone)]
pub struct AppState {
    hub: Arc<Mutex<Hub>>,
    /// LAN base URL injected into index.html so join links reach guests.
    public_base: Arc<str>,
    next_conn: Arc<AtomicU64>,
    port: u16,
    control_token: Arc<str>,
    online_socket: Arc<tokio::sync::Mutex<()>>,
    injector: Injector,
    capture_eligibility: online_control::CaptureEligibility,
    device_store: Option<Arc<device_store::Store>>,
}

pub struct RunningServer {
    pub port: u16,
    pub public_base: String,
    pub injector_available: bool,
}

/// Bind and serve. Returns once the listener is bound; the server runs on the
/// provided runtime until the process exits.
pub async fn serve(
    bind: SocketAddr,
    public_ip: String,
    injector: Injector,
    control_token: Arc<str>,
    capture_eligibility: online_control::CaptureEligibility,
    data_directory: Option<PathBuf>,
) -> std::io::Result<RunningServer> {
    let listener = tokio::net::TcpListener::bind(bind).await?;
    let port = listener.local_addr()?.port();
    let public_base = format!("http://{public_ip}:{port}/");
    let injector_available = injector.available();

    let state = AppState {
        hub: Arc::new(Mutex::new(Hub::new(injector.clone()))),
        public_base: Arc::from(public_base.as_str()),
        next_conn: Arc::new(AtomicU64::new(1)),
        port,
        control_token,
        online_socket: Arc::new(tokio::sync::Mutex::new(())),
        injector,
        capture_eligibility,
        device_store: data_directory.map(device_store::Store::new).map(Arc::new),
    };

    let app = Router::new()
        .route(WS_PATH, get(ws_handler))
        .route(online_control::PATH, get(online_ws_handler))
        .route(
            "/local/device-profile",
            post(device_profile).layer(DefaultBodyLimit::max(2048)),
        )
        .fallback(static_handler);
    #[cfg(all(target_os = "linux", feature = "wayland-experimental"))]
    let app = app.route(screeninvite_wayland::bridge::PATH, get(wayland_ws_handler));
    let app = app.with_state(state);

    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    Ok(RunningServer {
        port,
        public_base,
        injector_available,
    })
}

async fn device_profile(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
    Json(request): Json<device_store::PairRequest>,
) -> Response {
    let candidate = headers
        .get("x-screeninvite-token")
        .and_then(|value| value.to_str().ok());
    if !online_control::local_request(peer, &headers, state.port)
        || !candidate.is_some_and(|value| online_control::same_token(value, &state.control_token))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !device_store::valid_request(&request) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(store) = state.device_store else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(Ok(device)) = tokio::task::spawn_blocking(move || store.pair(request)).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    ([(header::CACHE_CONTROL, "no-store")], Json(device)).into_response()
}

async fn online_ws_handler(
    ws: WebSocketUpgrade,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    if !online_control::authorize(peer, &headers, state.port, &state.control_token) {
        return (
            StatusCode::FORBIDDEN,
            "Local desktop authorization required",
        )
            .into_response();
    }
    let Ok(ownership) = state.online_socket.try_lock_owned() else {
        return (StatusCode::CONFLICT, "Local control bridge already open").into_response();
    };
    ws.protocols([online_control::PROTOCOL])
        .max_message_size(online_control::MAX_MESSAGE_BYTES)
        .max_frame_size(online_control::MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            let _ownership = ownership;
            online_control::run(socket, state.hub, state.injector, state.capture_eligibility).await;
        })
}

#[cfg(all(target_os = "linux", feature = "wayland-experimental"))]
async fn wayland_ws_handler(
    ws: WebSocketUpgrade,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    use screeninvite_wayland::bridge;

    if !online_control::authorize_protocol(
        peer,
        &headers,
        state.port,
        &state.control_token,
        bridge::PROTOCOL,
    ) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !crate::injector::is_wayland_session() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(ownership) = state.online_socket.try_lock_owned() else {
        return (
            StatusCode::CONFLICT,
            "Local capture or control bridge already open",
        )
            .into_response();
    };
    ws.protocols([bridge::PROTOCOL])
        .max_message_size(bridge::MAX_COMMAND_BYTES)
        .max_frame_size(bridge::MAX_COMMAND_BYTES)
        .max_write_buffer_size(bridge::MAX_WRITE_BUFFER_BYTES)
        .on_upgrade(move |socket| async move {
            let _ownership = ownership;
            bridge::run(socket, parse_wayland_input).await;
        })
}

#[cfg(all(target_os = "linux", feature = "wayland-experimental"))]
fn parse_wayland_input(value: serde_json::Value) -> Option<screeninvite_wayland::Input> {
    use crate::protocol::InputEvent;
    use screeninvite_wayland::{Input, PointerButton};

    let event: InputEvent = serde_json::from_value(value).ok()?;
    if !event.is_valid() {
        return None;
    }
    let pointer_button = |value| match value {
        0 => Some(PointerButton::Primary),
        1 => Some(PointerButton::Middle),
        2 => Some(PointerButton::Secondary),
        _ => None,
    };
    Some(match event {
        InputEvent::Move { x, y } => Input::Move { x, y },
        InputEvent::Down { x, y, button } => Input::Press {
            x,
            y,
            button: pointer_button(button)?,
        },
        InputEvent::Up { button } => Input::Release {
            button: pointer_button(button)?,
        },
        InputEvent::Wheel { dx, dy } => Input::Scroll { dx, dy },
        InputEvent::Key { key, down } => Input::Key { key, down },
    })
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    State(state): State<AppState>,
) -> Response {
    // Same-origin check: browsers always send Origin, and the app's own client
    // connects via its page host. Reject a foreign Origin (cross-site hijack);
    // allow Origin-less clients (native tools).
    if let Some(origin) = headers.get(header::ORIGIN) {
        let host = headers.get(header::HOST).and_then(|h| h.to_str().ok());
        let origin_host = origin
            .to_str()
            .ok()
            .and_then(|o| o.parse::<Uri>().ok())
            .and_then(|u| u.authority().map(|a| a.as_str().to_string()));
        if origin_host.as_deref() != host {
            return (StatusCode::FORBIDDEN, "cross-origin websocket refused").into_response();
        }
    }
    ws.on_upgrade(move |socket| handle_socket(socket, state))
}

async fn handle_socket(socket: WebSocket, state: AppState) {
    let conn: ConnId = state.next_conn.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = socket.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    state.hub.lock().unwrap().add_connection(conn, tx);

    // Writer task: drains outgoing frames. A close sentinel becomes a real
    // WebSocket close frame with the protocol's code.
    let writer = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if let Some(code) = parse_close_sentinel(&frame) {
                let _ = sink
                    .send(Message::Close(Some(CloseFrame {
                        code,
                        reason: "".into(),
                    })))
                    .await;
                break;
            }
            if sink.send(Message::Text(frame.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(message)) = stream.next().await {
        match message {
            Message::Text(text) => {
                let outcome = state.hub.lock().unwrap().handle_text(conn, &text);
                if outcome.close.is_some() {
                    break;
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    state.hub.lock().unwrap().remove_connection(conn);
    writer.abort();
}

async fn static_handler(uri: Uri, State(state): State<AppState>) -> Response {
    let path = uri.path().trim_start_matches('/');
    let candidate = if path.is_empty() { "index.html" } else { path };

    // Serve the asset if present; otherwise fall back to index.html (SPA).
    let (data, name) = match WebAssets::get(candidate) {
        Some(file) => (file.data, candidate.to_string()),
        None => match WebAssets::get("index.html") {
            Some(file) => (file.data, "index.html".to_string()),
            None => return (StatusCode::NOT_FOUND, "not found").into_response(),
        },
    };

    let mime = mime_guess::from_path(&name).first_or_octet_stream();

    if name == "index.html" {
        // Inject the LAN base so the host view's join links/QR are reachable
        // even though the desktop window itself is loaded on localhost.
        let html = String::from_utf8_lossy(&data).replacen(
            "<head>",
            &format!(
                "<head><script>window.__srpPublicBase__={:?};</script>",
                state.public_base.as_ref()
            ),
            1,
        );
        return Response::builder()
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(Body::from(html))
            .unwrap();
    }

    Response::builder()
        .header(header::CONTENT_TYPE, mime.as_ref())
        .body(Body::from(data.into_owned()))
        .unwrap()
}
