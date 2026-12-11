//! Local-only broker for control approved in the desktop host window.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::http::{header, HeaderMap};
use rand::distr::Alphanumeric;
use rand::Rng;
use serde::Deserialize;
use tokio::time::{timeout_at, Instant};

use crate::hub::Hub;
use crate::injector::{HeldInputs, Injector};
use crate::protocol::InputEvent;

pub const PATH: &str = "/ws/online-control";
pub const PROTOCOL: &str = "screeninvite-control-v1";
pub const MAX_MESSAGE_BYTES: usize = 1024;
const MAX_MESSAGES_PER_SECOND: u32 = 320;
const GRANT_TTL: Duration = Duration::from_secs(5);

pub type CaptureEligibility = Arc<dyn Fn() -> Result<(), &'static str> + Send + Sync>;

pub fn new_token() -> String {
    rand::rng()
        .sample_iter(Alphanumeric)
        .take(48)
        .map(char::from)
        .collect()
}

pub fn authorize(peer: SocketAddr, headers: &HeaderMap, port: u16, token: &str) -> bool {
    authorize_protocol(peer, headers, port, token, PROTOCOL)
}

pub fn authorize_protocol(
    peer: SocketAddr,
    headers: &HeaderMap,
    port: u16,
    token: &str,
    expected: &str,
) -> bool {
    if !local_request(peer, headers, port) {
        return false;
    }

    // Authenticate the upgrade without putting the token into the URL or
    // echoing it in the negotiated subprotocol.
    let Some(offered) = headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let mut protocols = offered.split(',').map(str::trim);
    match (protocols.next(), protocols.next(), protocols.next()) {
        (Some(protocol), Some(value), None) => protocol == expected && same_token(value, token),
        _ => false,
    }
}

pub fn local_request(peer: SocketAddr, headers: &HeaderMap, port: u16) -> bool {
    let host = format!("localhost:{port}");
    let origin = format!("http://{host}");
    let header_matches = |header, expected: &str| {
        headers.get(header).and_then(|value| value.to_str().ok()) == Some(expected)
    };
    peer.ip().is_loopback()
        && header_matches(header::HOST, &host)
        && header_matches(header::ORIGIN, &origin)
}

pub fn same_token(candidate: &str, token: &str) -> bool {
    candidate.len() == token.len()
        && candidate
            .bytes()
            .zip(token.bytes())
            .fold(0, |difference, (left, right)| difference | (left ^ right))
            == 0
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "lowercase", deny_unknown_fields)]
enum LocalMessage {
    Control { enabled: bool },
    Input { ev: InputEvent },
    Release,
    Heartbeat,
}

struct Grant {
    active: Arc<AtomicBool>,
    injector: Injector,
    deadline: Instant,
}

struct OnlineControl {
    injector: Injector,
    hub: Arc<Mutex<Hub>>,
    held: HeldInputs,
    grant: Option<Grant>,
    eligible: CaptureEligibility,
}

impl OnlineControl {
    fn new(hub: Arc<Mutex<Hub>>, injector: Injector, eligible: CaptureEligibility) -> Self {
        Self {
            injector,
            hub,
            held: HeldInputs::default(),
            grant: None,
            eligible,
        }
    }

    fn available(&self) -> Result<(), &'static str> {
        (self.eligible)()?;
        if !self.injector.available() {
            return Err("This desktop has no available input backend.");
        }
        Ok(())
    }

    fn handle(&mut self, message: LocalMessage) -> Result<(), &'static str> {
        // Check the environment on grant as well as periodically while a
        // grant is live, so a monitor hot-plug also returns to view-only.
        if matches!(message, LocalMessage::Control { enabled: true })
            || (self.grant.is_some() && matches!(message, LocalMessage::Heartbeat))
        {
            self.available()?;
        }
        match message {
            LocalMessage::Control { enabled: true } => {
                if self.grant.is_none() {
                    self.hub.lock().unwrap().set_online_control(true);
                    let active = Arc::new(AtomicBool::new(true));
                    self.grant = Some(Grant {
                        injector: self.injector.with_grant(active.clone()),
                        active,
                        deadline: Instant::now() + GRANT_TTL,
                    });
                }
            }
            LocalMessage::Control { enabled: false } => self.revoke(),
            LocalMessage::Release => self.held.release(&self.injector),
            LocalMessage::Heartbeat => {
                if let Some(grant) = self.grant.as_mut() {
                    grant.deadline = Instant::now() + GRANT_TTL;
                }
            }
            LocalMessage::Input { ev } => {
                if !ev.is_valid() || !self.held.can_hold(&ev) {
                    return Err("Invalid local input");
                }
                if let Some(grant) = &self.grant {
                    self.held.forward(&grant.injector, ev);
                }
            }
        }
        Ok(())
    }

    fn revoke(&mut self) {
        if let Some(grant) = self.grant.take() {
            grant.active.store(false, Ordering::Release);
            self.held.release(&self.injector);
            self.hub.lock().unwrap().set_online_control(false);
        }
    }
}

impl Drop for OnlineControl {
    fn drop(&mut self) {
        self.revoke();
    }
}

async fn send_status(socket: &mut WebSocket, availability: Result<(), &str>) -> bool {
    let status = match availability {
        Ok(()) => serde_json::json!({ "t": "injector:status", "available": true }),
        Err(reason) => {
            serde_json::json!({ "t": "injector:status", "available": false, "reason": reason })
        }
    };
    socket
        .send(Message::Text(status.to_string().into()))
        .await
        .is_ok()
}

pub async fn run(
    mut socket: WebSocket,
    hub: Arc<Mutex<Hub>>,
    injector: Injector,
    eligible: CaptureEligibility,
) {
    let mut control = OnlineControl::new(hub, injector, eligible);
    if !send_status(&mut socket, control.available()).await {
        return;
    }
    let mut bucket_start = Instant::now();
    let mut frames = 0;
    let close_reason = loop {
        let next = if let Some(grant) = &control.grant {
            let deadline = grant.deadline;
            match timeout_at(deadline, socket.recv()).await {
                Ok(next) if Instant::now() < deadline => next,
                _ => break "Local control grant expired",
            }
        } else {
            socket.recv().await
        };

        let Some(Ok(frame)) = next else { return };
        if bucket_start.elapsed() >= Duration::from_secs(1) {
            bucket_start = Instant::now();
            frames = 0;
        }
        frames += 1;
        if frames > MAX_MESSAGES_PER_SECOND {
            break "Input rate exceeded";
        }
        match frame {
            Message::Close(_) => return,
            Message::Ping(_) | Message::Pong(_) => continue,
            Message::Text(text) => match serde_json::from_str::<LocalMessage>(&text) {
                Ok(message) => {
                    if let Err(reason) = control.handle(message) {
                        control.revoke();
                        let _ = send_status(&mut socket, Err(reason)).await;
                        break reason;
                    }
                }
                Err(_) => break "Invalid local control message",
            },
            Message::Binary(_) => break "Expected a text message",
        }
    };
    // End authorization before writing the close to the client. Drop handles
    // the same cleanup if the connection ends without a close frame.
    control.revoke();
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: 1008,
            reason: close_reason.into(),
        })))
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::injector::InjectCmd;
    use axum::http::HeaderValue;

    #[test]
    fn upgrade_requires_loopback_origin_host_and_window_token() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("localhost:4567"));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:4567"),
        );
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("screeninvite-control-v1, secret"),
        );
        let loopback = "127.0.0.1:1234".parse().unwrap();
        let remote = "192.168.1.5:1234".parse().unwrap();
        assert!(authorize(loopback, &headers, 4567, "secret"));
        assert!(!authorize(remote, &headers, 4567, "secret"));
        assert!(!authorize(loopback, &headers, 4567, "mistaken"));
        let experimental = "screeninvite-wayland-v1";
        assert!(!authorize_protocol(
            loopback,
            &headers,
            4567,
            "secret",
            experimental
        ));
        let ordinary_protocol = headers
            .insert(
                header::SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_static("screeninvite-wayland-v1, secret"),
            )
            .unwrap();
        assert!(authorize_protocol(
            loopback,
            &headers,
            4567,
            "secret",
            experimental
        ));
        assert!(!authorize_protocol(
            remote,
            &headers,
            4567,
            "secret",
            experimental
        ));
        assert!(!authorize(loopback, &headers, 4567, "secret"));
        headers.insert(header::SEC_WEBSOCKET_PROTOCOL, ordinary_protocol);
        headers.insert(header::HOST, HeaderValue::from_static("site.example:4567"));
        assert!(!authorize(loopback, &headers, 4567, "secret"));
        headers.insert(header::HOST, HeaderValue::from_static("localhost:4567"));
        headers.remove(header::ORIGIN);
        assert!(!authorize(loopback, &headers, 4567, "secret"));
    }

    #[test]
    fn inactive_control_blocks_input_and_revoke_releases_pressed_state() {
        let (injector, drain) = Injector::recording_for_tests();
        let hub = Arc::new(Mutex::new(Hub::new(injector.clone())));
        let mut control = OnlineControl::new(hub, injector, Arc::new(|| Ok(())));
        control
            .handle(LocalMessage::Input {
                ev: InputEvent::Down {
                    x: 0.5,
                    y: 0.5,
                    button: 0,
                },
            })
            .unwrap();
        assert!(drain().is_empty());
        control
            .handle(LocalMessage::Control { enabled: true })
            .unwrap();
        control
            .handle(LocalMessage::Input {
                ev: InputEvent::Down {
                    x: 0.5,
                    y: 0.5,
                    button: 0,
                },
            })
            .unwrap();
        assert!(matches!(
            drain().as_slice(),
            [
                InjectCmd::Move { .. },
                InjectCmd::Button {
                    button: 0,
                    down: true
                }
            ]
        ));
        control
            .handle(LocalMessage::Input {
                ev: InputEvent::Move { x: 0.4, y: 0.4 },
            })
            .unwrap();
        control
            .handle(LocalMessage::Control { enabled: false })
            .unwrap();
        assert!(matches!(
            drain().as_slice(),
            [InjectCmd::Button {
                button: 0,
                down: false
            }]
        ));
    }

    #[test]
    fn a_queued_keyup_still_runs_after_revocation() {
        let (injector, drain) = Injector::recording_for_tests();
        let hub = Arc::new(Mutex::new(Hub::new(injector.clone())));
        let mut control = OnlineControl::new(hub, injector, Arc::new(|| Ok(())));
        control
            .handle(LocalMessage::Control { enabled: true })
            .unwrap();
        control
            .handle(LocalMessage::Input {
                ev: InputEvent::Key {
                    key: "Shift".into(),
                    down: true,
                },
            })
            .unwrap();
        assert!(matches!(
            drain().as_slice(),
            [InjectCmd::Key { down: true, .. }]
        ));
        control
            .handle(LocalMessage::Input {
                ev: InputEvent::Key {
                    key: "Shift".into(),
                    down: false,
                },
            })
            .unwrap();
        drop(control);
        assert!(matches!(
            drain().as_slice(),
            [InjectCmd::Key { down: false, .. }]
        ));
    }

    #[test]
    fn refusing_the_display_grant_keeps_the_broker_view_only() {
        let (injector, drain) = Injector::recording_for_tests();
        let hub = Arc::new(Mutex::new(Hub::new(injector.clone())));
        let mut control = OnlineControl::new(hub, injector, Arc::new(|| Err("multiple displays")));
        assert_eq!(
            control.handle(LocalMessage::Control { enabled: true }),
            Err("multiple displays")
        );
        assert!(control.grant.is_none());
        control
            .handle(LocalMessage::Input {
                ev: InputEvent::Move { x: 0.4, y: 0.4 },
            })
            .unwrap();
        assert!(drain().is_empty());
    }
}
