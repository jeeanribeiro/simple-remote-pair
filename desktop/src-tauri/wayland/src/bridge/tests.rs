use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use axum::{
    extract::{State, WebSocketUpgrade},
    response::Response,
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex};
use tokio_tungstenite::{
    connect_async, tungstenite::Message as ClientFrame, MaybeTlsStream, WebSocketStream,
};

use super::*;
use crate::capture::SyntheticSource;

const SESSION: &str = "1234567890abcdef1234567890abcdef";
const PAIR: &[u8] = &[1, 2, 3, 255];
type Client = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[test]
fn transport_bounds_preserve_edges_and_packet_size() {
    let width: u32 = 1600;
    let height: u32 = 1000;
    let mut source = vec![0; width as usize * height as usize * 4];
    source[..4].copy_from_slice(&[1, 2, 3, 255]);
    source[(width as usize * height as usize - 1) * 4..].copy_from_slice(&[5, 6, 7, 255]);
    let output = frame_packet(1, (width, height), &source).unwrap();
    assert_eq!(
        &output[..HEADER_BYTES],
        &[1, 0, 0, 0, 128, 4, 0, 0, 208, 2, 0, 0]
    );
    assert_eq!(&output[HEADER_BYTES..HEADER_BYTES + 4], &[1, 2, 3, 255]);
    assert_eq!(&output[output.len() - 4..], &[5, 6, 7, 255]);
    assert_eq!(output.len(), HEADER_BYTES + 1152 * 720 * 4);
    assert!(frame_packet(0, (width, height), &source).is_err());
    assert!(frame_packet(1, (width, height), &source[..source.len() - 1]).is_err());
}

#[derive(Clone)]
struct TestEndpoint {
    frames: Arc<Mutex<Option<CaptureFrames>>>,
    approvals: Arc<AtomicUsize>,
    completed: Arc<Mutex<Option<oneshot::Sender<BridgeResult>>>>,
}

async fn route(ws: WebSocketUpgrade, State(state): State<TestEndpoint>) -> Response {
    ws.max_message_size(MAX_COMMAND_BYTES)
        .max_frame_size(MAX_COMMAND_BYTES)
        .max_write_buffer_size(MAX_WRITE_BUFFER_BYTES)
        .on_upgrade(move |mut socket| async move {
            let mut rate = RateLimit::new();
            let mut frames = state.frames.lock().await.take().unwrap();
            let result = async {
                let id = receive_start(&mut socket, &mut rate).await?.unwrap();
                stream_session(
                    &mut socket,
                    &id,
                    &mut frames,
                    &mut rate,
                    |_| panic!("unapproved input reached the backend"),
                    true,
                    |_| {
                        state.approvals.fetch_add(1, Ordering::Relaxed);
                        Err(InputError::UnverifiedCapture)
                    },
                )
                .await
            }
            .await;
            if let Some(done) = state.completed.lock().await.take() {
                let _ = done.send(result);
            }
        })
}

async fn to_server(client: &mut Client, message: Value) {
    client
        .send(ClientFrame::Text(message.to_string().into()))
        .await
        .unwrap();
}

async fn from_server(client: &mut Client) -> ClientFrame {
    timeout(Duration::from_secs(2), client.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

async fn status(client: &mut Client) -> Value {
    let frame = from_server(client).await;
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

fn assert_frame(message: ClientFrame, sequence: u8, color: &[u8]) {
    assert!(matches!(&message, ClientFrame::Binary(_)));
    let bytes = message.into_data();
    assert_eq!(
        &bytes[..HEADER_BYTES],
        &[sequence, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0]
    );
    assert_eq!(&bytes[HEADER_BYTES..], color.repeat(4));
}

#[tokio::test]
async fn localhost_socket_sends_latest_frame_only_and_waits_for_ack_before_control() {
    let (source, frames) = SyntheticSource::open();
    let (done, completed) = oneshot::channel();
    let approvals = Arc::new(AtomicUsize::new(0));
    let endpoint = TestEndpoint {
        frames: Arc::new(Mutex::new(Some(frames))),
        approvals: approvals.clone(),
        completed: Arc::new(Mutex::new(Some(done))),
    };
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let router = Router::new().route(PATH, get(route)).with_state(endpoint);
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let (mut client, _) = connect_async(format!("ws://{address}{PATH}"))
        .await
        .unwrap();

    to_server(
        &mut client,
        json!({"t":"capture:start", "sessionId":SESSION}),
    )
    .await;
    source.frame(PAIR.try_into().unwrap());
    assert_frame(from_server(&mut client).await, 1, PAIR);

    let grant = json!({"t":"control", "sessionId":SESSION, "guestId":"guest-1", "enabled":true});
    to_server(&mut client, grant.clone()).await;
    let denied = status(&mut client).await;
    assert_eq!(denied["guestId"], "guest-1");
    assert_eq!(denied["enabled"], false);
    assert_eq!(approvals.load(Ordering::Relaxed), 0);

    source.frame([10, 20, 30, 255]);
    source.frame([50, 60, 70, 255]);
    assert!(timeout(Duration::from_millis(150), client.next())
        .await
        .is_err());
    to_server(&mut client, json!({"t":"frame:ack", "sequence":1})).await;
    let ready = status(&mut client).await;
    assert_eq!(ready["t"], "injector:status");
    assert_eq!(ready["available"], true);
    assert_frame(from_server(&mut client).await, 2, &[50, 60, 70, 255]);

    to_server(&mut client, grant).await;
    let denied = status(&mut client).await;
    assert_eq!(denied["enabled"], false);
    assert_eq!(approvals.load(Ordering::Relaxed), 1);
    to_server(&mut client, json!({"t":"input", "sessionId":SESSION, "guestId":"guest-1", "ev":{"k":"key","key":"a","down":true}})).await;
    source.close();
    assert_eq!(
        timeout(Duration::from_secs(2), completed)
            .await
            .unwrap()
            .unwrap(),
        Err("The verified Wayland monitor stopped sharing.")
    );
    server.abort();
}
