//! Media and control transport for an already-authenticated desktop WebSocket.

use std::future::{pending, Future};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::time::{interval, sleep_until, timeout, Instant, MissedTickBehavior};

use crate::portal::PortalCapture;
use crate::{CaptureFrames, ControlGrant, Input, InputError};

pub const PATH: &str = "/ws/wayland-capture";
pub const PROTOCOL: &str = "screeninvite-wayland-v1";
pub const MAX_COMMAND_BYTES: usize = 1024;
pub const MAX_WRITE_BUFFER_BYTES: usize = 4 * 1024 * 1024;
const MAX_MESSAGES_PER_SECOND: usize = 320;
const HEADER_BYTES: usize = 12;
const MAX_SOURCE_DIMENSION: u32 = 8192;
const MAX_FRAME_BYTES: usize = HEADER_BYTES + 1280 * 720 * 4;
const FRAME_INTERVAL: Duration = Duration::from_millis(67);
const START_TIMEOUT: Duration = Duration::from_secs(8);
const FRAME_ACK_TIMEOUT: Duration = Duration::from_secs(3);
const VIEW_START_TIMEOUT: Duration = Duration::from_secs(12);
const VIEW_TIMEOUT: Duration = Duration::from_secs(6);
const WRITE_TIMEOUT: Duration = Duration::from_secs(1);

type BridgeResult<T = ()> = Result<T, &'static str>;
type ParseInput = fn(Value) -> Option<Input>;

#[derive(Deserialize)]
#[serde(tag = "t", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Command {
    #[serde(rename = "capture:start")]
    Start { session_id: String },
    #[serde(rename = "capture:heartbeat")]
    ViewHeartbeat { session_id: String },
    #[serde(rename = "capture:stop")]
    Stop { session_id: String },
    #[serde(rename = "frame:ack")]
    FrameAck { sequence: u32 },
    #[serde(rename = "control")]
    Control {
        session_id: String,
        guest_id: String,
        enabled: bool,
    },
    #[serde(rename = "heartbeat")]
    ControlHeartbeat {
        session_id: String,
        guest_id: String,
    },
    #[serde(rename = "input")]
    Input {
        session_id: String,
        guest_id: String,
        ev: Value,
    },
    #[serde(rename = "release")]
    Release {
        session_id: String,
        guest_id: String,
    },
}

impl Command {
    fn session(&self) -> Option<&str> {
        match self {
            Self::Start { session_id }
            | Self::ViewHeartbeat { session_id }
            | Self::Stop { session_id }
            | Self::Control { session_id, .. }
            | Self::ControlHeartbeat { session_id, .. }
            | Self::Input { session_id, .. }
            | Self::Release { session_id, .. } => Some(session_id),
            Self::FrameAck { .. } => None,
        }
    }

    fn guest(&self) -> Option<&str> {
        match self {
            Self::Control { guest_id, .. }
            | Self::ControlHeartbeat { guest_id, .. }
            | Self::Input { guest_id, .. }
            | Self::Release { guest_id, .. } => Some(guest_id),
            _ => None,
        }
    }
}

struct RateLimit {
    started: Instant,
    messages: usize,
}

impl RateLimit {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            messages: 0,
        }
    }

    fn check(&mut self) -> BridgeResult {
        if self.started.elapsed() >= Duration::from_secs(1) {
            self.started = Instant::now();
            self.messages = 0;
        }
        self.messages += 1;
        if self.messages > MAX_MESSAGES_PER_SECOND {
            return Err("The local capture message rate was exceeded.");
        }
        Ok(())
    }
}

/// Call only after the desktop verifies loopback peer, Host, Origin, the
/// window capability and exclusive ownership of the local connection.
pub async fn run(mut socket: WebSocket, parse_input: ParseInput) {
    let result = run_session(&mut socket, parse_input, PortalCapture::request(None)).await;
    if let Err(reason) = result {
        let _ = send_json(&mut socket, json!({"t": "capture:error", "reason": reason})).await;
        let _ = send(
            &mut socket,
            Message::Close(Some(CloseFrame {
                code: 1008,
                reason: reason.into(),
            })),
        )
        .await;
    } else {
        let _ = send(&mut socket, Message::Close(None)).await;
    }
}

async fn run_session(
    socket: &mut WebSocket,
    parse_input: ParseInput,
    portal_request: impl Future<Output = Result<PortalCapture, crate::portal::PortalError>>,
) -> BridgeResult {
    send_availability(
        socket,
        false,
        Some("Choose a monitor in the Wayland portal."),
    )
    .await?;
    let mut rate = RateLimit::new();
    let Some(session) = receive_start(socket, &mut rate).await? else {
        return Ok(());
    };
    // A local window close or Stop remains effective while the picker is open.
    tokio::pin!(portal_request);
    let mut portal = loop {
        tokio::select! {
            biased;
            message = socket.recv() => match decode(message, &mut rate)? {
                Decoded::Disconnect => return Ok(()),
                Decoded::KeepAlive => {},
                Decoded::Command(Command::Stop { session_id }) if session_id == session => return Ok(()),
                Decoded::Command(Command::ViewHeartbeat { session_id }) if session_id == session => {},
                _ => return Err("Unexpected message while the Wayland picker is open."),
            },
            result = &mut portal_request => break result.map_err(|_| "The Wayland portal did not approve a verifiable monitor.")?,
        }
    };
    let mut frames = match portal.start_frames() {
        Ok(frames) => frames,
        Err(_) => {
            let _ = portal.close().await;
            return Err("Cannot start a verified PipeWire capture.");
        }
    };
    let control_available = portal.control_available();
    let result = stream_session(
        socket,
        &session,
        &mut frames,
        &mut rate,
        parse_input,
        control_available,
        |frames| portal.approve_input(frames),
    )
    .await;
    drop(frames);
    let _ = portal.close().await;
    result
}

async fn receive_start(
    socket: &mut WebSocket,
    rate: &mut RateLimit,
) -> BridgeResult<Option<String>> {
    timeout(START_TIMEOUT, async {
        loop {
            match decode(socket.recv().await, rate)? {
                Decoded::Disconnect => return Ok(None),
                Decoded::KeepAlive => {}
                Decoded::Command(Command::Start { session_id }) if valid_session(&session_id) => {
                    return Ok(Some(session_id))
                }
                _ => return Err("A valid local capture session is required."),
            }
        }
    })
    .await
    .map_err(|_| "No local capture session was started.")?
}

struct ApprovedGuest {
    id: String,
    control: ControlGrant,
}

struct StreamSession {
    sequence: u32,
    outstanding: Option<(u32, Instant)>,
    first_frame_acknowledged: bool,
    view_deadline: Instant,
    guest: Option<ApprovedGuest>,
}

impl StreamSession {
    fn new() -> Self {
        Self {
            sequence: 0,
            outstanding: None,
            first_frame_acknowledged: false,
            view_deadline: Instant::now() + VIEW_START_TIMEOUT,
            guest: None,
        }
    }

    fn acknowledge(&mut self, sequence: u32) -> BridgeResult<bool> {
        let Some((expected, deadline)) = self.outstanding else {
            return Err("Unexpected Wayland video acknowledgement.");
        };
        if expected != sequence || Instant::now() >= deadline {
            return Err("Invalid or expired Wayland video acknowledgement.");
        }
        self.outstanding = None;
        let first = !self.first_frame_acknowledged;
        self.first_frame_acknowledged = true;
        if first {
            self.view_deadline = Instant::now() + VIEW_TIMEOUT;
        }
        Ok(first)
    }

    fn input_for(&self, guest: &str) -> Option<&ControlGrant> {
        self.guest
            .as_ref()
            .filter(|active| active.id == guest)
            .map(|active| &active.control)
    }

    async fn revoke(&mut self) -> BridgeResult {
        if let Some(guest) = self.guest.take() {
            // A timed-out revoke still signals the writer via ControlGrant's
            // drop. The caller then closes its portal capture as well.
            timeout(Duration::from_secs(3), guest.control.revoke())
                .await
                .map_err(|_| "The previous Wayland input grant did not end.")?
                .map_err(|_| "The previous Wayland input grant could not release its controls.")?;
        }
        Ok(())
    }
}

async fn stream_session(
    socket: &mut WebSocket,
    id: &str,
    frames: &mut CaptureFrames,
    rate: &mut RateLimit,
    parse_input: ParseInput,
    control_available: bool,
    mut approve: impl FnMut(&CaptureFrames) -> Result<ControlGrant, InputError>,
) -> BridgeResult {
    let mut state = StreamSession::new();
    let result = stream_loop(
        socket,
        id,
        frames,
        rate,
        parse_input,
        control_available,
        &mut approve,
        &mut state,
    )
    .await;
    let revoked = state.revoke().await;
    result.and(revoked)
}

enum Event {
    CaptureClosed,
    GrantClosed,
    Deadline,
    Incoming(Option<Result<Message, axum::Error>>),
    VideoTick,
}

async fn stream_loop(
    socket: &mut WebSocket,
    id: &str,
    frames: &mut CaptureFrames,
    rate: &mut RateLimit,
    parse_input: ParseInput,
    control_available: bool,
    approve: &mut impl FnMut(&CaptureFrames) -> Result<ControlGrant, InputError>,
    state: &mut StreamSession,
) -> BridgeResult {
    let mut frame_timer = interval(FRAME_INTERVAL);
    frame_timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let closed = frames.watch.clone().closed();
    tokio::pin!(closed);
    loop {
        let deadline = state
            .outstanding
            .map(|(_, when)| when.min(state.view_deadline))
            .unwrap_or(state.view_deadline);
        let event = tokio::select! {
            biased;
            _ = &mut closed => Event::CaptureClosed,
            _ = sleep_until(deadline) => Event::Deadline,
            _ = grant_closed(state.guest.as_ref()) => Event::GrantClosed,
            message = socket.recv() => Event::Incoming(message),
            _ = frame_timer.tick() => Event::VideoTick,
        };
        match event {
            Event::CaptureClosed => return Err("The verified Wayland monitor stopped sharing."),
            Event::Deadline => return Err("The local Wayland viewer stopped responding."),
            Event::GrantClosed => {
                if let Some(guest) = state.guest.as_ref() {
                    let id = guest.id.clone();
                    state.revoke().await?;
                    send_control(
                        socket,
                        &id,
                        false,
                        Some("The local Wayland control grant ended."),
                    )
                    .await?;
                }
            }
            Event::VideoTick if state.outstanding.is_none() => {
                if let Some(frame) = frames.take_latest() {
                    let sequence = state
                        .sequence
                        .checked_add(1)
                        .ok_or("The Wayland frame sequence ended.")?;
                    let packet = frame_packet(sequence, frame.size(), frame.rgba())?;
                    send(socket, Message::Binary(packet.into())).await?;
                    state.sequence = sequence;
                    state.outstanding = Some((sequence, Instant::now() + FRAME_ACK_TIMEOUT));
                }
            }
            Event::VideoTick => {}
            Event::Incoming(message) => {
                let command = match decode(message, rate)? {
                    Decoded::Disconnect => return Ok(()),
                    Decoded::KeepAlive => continue,
                    Decoded::Command(command) => command,
                };
                if command.session().is_some_and(|session| session != id)
                    || command.guest().is_some_and(|guest| !valid_guest(guest))
                {
                    return Err("The local Wayland access belongs to a different session.");
                }
                match command {
                    Command::Start { .. } => {
                        return Err("The local capture session is already open.")
                    }
                    Command::Stop { .. } => return Ok(()),
                    Command::ViewHeartbeat { .. } => {
                        if state.first_frame_acknowledged {
                            state.view_deadline = Instant::now() + VIEW_TIMEOUT;
                        }
                    }
                    Command::FrameAck { sequence } => {
                        if state.acknowledge(sequence)? {
                            let reason = (!control_available).then_some(
                                "The Wayland portal did not grant keyboard and pointer access.",
                            );
                            send_availability(socket, control_available, reason).await?;
                        }
                    }
                    Command::Control {
                        guest_id, enabled, ..
                    } => {
                        change_control(
                            socket,
                            state,
                            frames,
                            &guest_id,
                            enabled && control_available,
                            enabled,
                            approve,
                        )
                        .await?;
                    }
                    Command::ControlHeartbeat { guest_id, .. } => {
                        if let Some(grant) = state.input_for(&guest_id) {
                            grant.renew().map_err(|_| {
                                "The Wayland input grant has stopped accepting commands."
                            })?;
                        }
                    }
                    Command::Input { guest_id, ev, .. } => {
                        if let Some(grant) = state.input_for(&guest_id) {
                            let input = parse_input(ev).ok_or("Invalid Wayland input.")?;
                            grant.input(input).map_err(|_| {
                                "The Wayland input grant has stopped accepting commands."
                            })?;
                        }
                    }
                    Command::Release { guest_id, .. } => {
                        if let Some(grant) = state.input_for(&guest_id) {
                            grant.release_inputs().map_err(|_| {
                                "The Wayland input grant has stopped accepting commands."
                            })?;
                        }
                    }
                }
            }
        }
    }
}

async fn change_control(
    socket: &mut WebSocket,
    state: &mut StreamSession,
    frames: &CaptureFrames,
    id: &str,
    allowed: bool,
    enabled: bool,
    approve: &mut impl FnMut(&CaptureFrames) -> Result<ControlGrant, InputError>,
) -> BridgeResult {
    if !enabled {
        if state.input_for(id).is_some() {
            state.revoke().await?;
        }
        return send_control(socket, id, false, None).await;
    }
    if !allowed {
        return send_control(
            socket,
            id,
            false,
            Some("The Wayland portal did not grant keyboard and pointer access."),
        )
        .await;
    }
    if !state.first_frame_acknowledged {
        return send_control(
            socket,
            id,
            false,
            Some("Wait for the first verified monitor frame."),
        )
        .await;
    }
    if state.input_for(id).is_some() {
        return send_control(socket, id, true, None).await;
    }
    if let Some(guest) = state.guest.as_ref() {
        let previous = guest.id.clone();
        state.revoke().await?;
        send_control(socket, &previous, false, None).await?;
    }
    match approve(frames) {
        Ok(control) => {
            state.guest = Some(ApprovedGuest {
                id: id.to_owned(),
                control,
            });
            send_control(socket, id, true, None).await
        }
        Err(_) => {
            send_control(
                socket,
                id,
                false,
                Some("The native Wayland capture is no longer verified for control."),
            )
            .await
        }
    }
}

async fn grant_closed(guest: Option<&ApprovedGuest>) {
    match guest {
        Some(guest) => guest.control.closed().await,
        None => pending().await,
    }
}

enum Decoded {
    Disconnect,
    KeepAlive,
    Command(Command),
}

fn decode(
    message: Option<Result<Message, axum::Error>>,
    rate: &mut RateLimit,
) -> BridgeResult<Decoded> {
    match message {
        None | Some(Err(_)) | Some(Ok(Message::Close(_))) => Ok(Decoded::Disconnect),
        Some(Ok(frame)) => {
            rate.check()?;
            match frame {
                Message::Text(text) if text.len() <= MAX_COMMAND_BYTES => {
                    serde_json::from_str(&text)
                        .map(Decoded::Command)
                        .map_err(|_| "Invalid local Wayland message.")
                }
                Message::Ping(_) | Message::Pong(_) => Ok(Decoded::KeepAlive),
                _ => Err("Expected a bounded text message from the local window."),
            }
        }
    }
}

fn valid_session(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_guest(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

async fn send(socket: &mut WebSocket, message: Message) -> BridgeResult {
    timeout(WRITE_TIMEOUT, socket.send(message))
        .await
        .map_err(|_| "The local Wayland socket stopped reading.")?
        .map_err(|_| "The local Wayland socket closed.")
}

async fn send_json(socket: &mut WebSocket, message: Value) -> BridgeResult {
    send(socket, Message::Text(message.to_string().into())).await
}

async fn send_availability(
    socket: &mut WebSocket,
    available: bool,
    reason: Option<&str>,
) -> BridgeResult {
    send_json(
        socket,
        json!({"t": "injector:status", "available": available, "reason": reason}),
    )
    .await
}

async fn send_control(
    socket: &mut WebSocket,
    guest: &str,
    enabled: bool,
    reason: Option<&str>,
) -> BridgeResult {
    send_json(
        socket,
        json!({"t": "control:status", "guestId": guest, "enabled": enabled, "reason": reason}),
    )
    .await
}

fn frame_packet(sequence: u32, (width, height): (u32, u32), rgba: &[u8]) -> BridgeResult<Vec<u8>> {
    if sequence == 0
        || width < 2
        || height < 2
        || width > MAX_SOURCE_DIMENSION
        || height > MAX_SOURCE_DIMENSION
        || rgba.len() != width as usize * height as usize * 4
    {
        return Err("Invalid native monitor frame size.");
    }
    let (max_width, max_height) = if width >= height {
        (1280, 720)
    } else {
        (720, 1280)
    };
    let (wn, hn) = (width.min(max_width), height.min(max_height));
    let (scale_num, scale_den) = if wn * height <= hn * width {
        (wn, width)
    } else {
        (hn, height)
    };
    let out_width = width * scale_num / scale_den;
    let out_height = height * scale_num / scale_den;
    let bytes = out_width as usize * out_height as usize * 4 + HEADER_BYTES;
    if out_width < 2 || out_height < 2 || bytes > MAX_FRAME_BYTES {
        return Err("The monitor frame does not fit the local video limits.");
    }

    let mut packet = Vec::with_capacity(bytes);
    packet.extend_from_slice(&sequence.to_le_bytes());
    packet.extend_from_slice(&out_width.to_le_bytes());
    packet.extend_from_slice(&out_height.to_le_bytes());
    if width == out_width && height == out_height {
        packet.extend_from_slice(rgba);
        return Ok(packet);
    }
    // Sample the whole verified rectangle, including both edges. Coordinates
    // stay normalized against the original portal monitor at any output size.
    for y in 0..out_height {
        let source_y = y * (height - 1) / (out_height - 1);
        for x in 0..out_width {
            let source_x = x * (width - 1) / (out_width - 1);
            let offset = (source_y as usize * width as usize + source_x as usize) * 4;
            packet.extend_from_slice(&rgba[offset..offset + 4]);
        }
    }
    Ok(packet)
}

#[cfg(test)]
mod tests;
