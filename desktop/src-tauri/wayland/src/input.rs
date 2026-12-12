//! Bounded, revocable input over the already-approved portal connection.

use std::collections::HashSet;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use ashpd::desktop::remote_desktop::{KeyState, NotifyPointerAxisOptions, RemoteDesktop};
use ashpd::desktop::Session;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::{sleep_until, timeout, Instant};
use xkeysym::{key, Keysym};

use crate::{capture::CaptureWatch, MonitorGeometry, PointerSpace};

const GRANT_TTL: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_millis(250);
const RELEASE_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_HELD_KEYS: usize = 32;
const QUEUE_CAPACITY: usize = 32;

/// Mouse buttons for desktop clicks and pointer gestures from mobile guests.
/// This API uses desktop pointer input, including when the guest taps a screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PointerButton {
    Primary,
    Middle,
    Secondary,
}

impl PointerButton {
    fn evdev_code(self) -> i32 {
        match self {
            Self::Primary => 0x110,
            Self::Middle => 0x112,
            Self::Secondary => 0x111,
        }
    }
}

pub enum Input {
    Move {
        x: f64,
        y: f64,
    },
    Press {
        x: f64,
        y: f64,
        button: PointerButton,
    },
    Release {
        button: PointerButton,
    },
    Scroll {
        dx: f64,
        dy: f64,
    },
    Key {
        key: String,
        down: bool,
    },
}

#[derive(Debug)]
pub enum InputError {
    UnverifiedCapture,
    GrantActive,
    GrantClosed,
    QueueFull,
    RequestTimeout,
    Portal(ashpd::Error),
}

impl fmt::Display for InputError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnverifiedCapture => {
                output.write_str("The native capture is no longer verified.")
            }
            Self::GrantActive => output.write_str("A local control grant is already active."),
            Self::GrantClosed => output.write_str("The local control grant has ended."),
            Self::QueueFull => output.write_str("The local control queue is full."),
            Self::RequestTimeout => {
                output.write_str("The Wayland portal timed out processing input.")
            }
            Self::Portal(error) => write!(output, "Wayland portal input: {error}"),
        }
    }
}

impl std::error::Error for InputError {}

pub(crate) struct ControlContext {
    desktop: Arc<RemoteDesktop>,
    session: Arc<Session<RemoteDesktop>>,
    portal_node: u32,
    geometry: MonitorGeometry,
    portal_open: watch::Receiver<()>,
    active: Arc<AtomicBool>,
    disabled: Arc<AtomicBool>,
}

impl ControlContext {
    pub(crate) fn new(
        desktop: RemoteDesktop,
        session: Arc<Session<RemoteDesktop>>,
        portal_node: u32,
        geometry: MonitorGeometry,
        portal_open: watch::Receiver<()>,
    ) -> Self {
        Self {
            desktop: Arc::new(desktop),
            session,
            portal_node,
            geometry,
            portal_open,
            active: Arc::new(AtomicBool::new(false)),
            disabled: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn approve(&self, capture: CaptureWatch) -> Result<ControlGrant, InputError> {
        let runtime = tokio::runtime::Handle::try_current().map_err(|_| InputError::GrantClosed)?;
        if self.disabled.load(Ordering::Acquire) || self.portal_open.has_changed().is_err() {
            return Err(InputError::GrantClosed);
        }
        let pointer_space = capture
            .latest()
            .and_then(|frame| self.geometry.bind(frame))
            .ok_or(InputError::UnverifiedCapture)?;
        self.active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| InputError::GrantActive)?;
        let (outgoing, incoming) = mpsc::channel(QUEUE_CAPACITY);
        let (stop, revoked) = oneshot::channel();
        let writer = Writer {
            desktop: self.desktop.clone(),
            session: self.session.clone(),
            portal_node: self.portal_node,
            portal_open: self.portal_open.clone(),
            capture,
            pointer_space,
            active: ActiveGrant(self.active.clone()),
            disabled: self.disabled.clone(),
            keys: HashSet::new(),
            buttons: HashSet::new(),
        };
        let task = runtime.spawn(writer.run(incoming, revoked));
        Ok(ControlGrant {
            outgoing,
            stop: Some(stop),
            task: Some(task),
        })
    }
}

enum GrantCommand {
    Input(Input),
    ReleaseHeld,
    Renew,
}

/// Retained only while the locally approved guest may control the monitor.
/// Drop immediately requests revocation through a separate control path.
#[must_use]
pub struct ControlGrant {
    outgoing: mpsc::Sender<GrantCommand>,
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<Result<(), InputError>>>,
}

impl ControlGrant {
    pub fn input(&self, event: Input) -> Result<(), InputError> {
        self.send(GrantCommand::Input(event))
    }

    /// Release held controls after the guest's input surface loses focus.
    pub fn release_inputs(&self) -> Result<(), InputError> {
        self.send(GrantCommand::ReleaseHeld)
    }

    /// The locally approved host connection must renew at intervals shorter
    /// than five seconds. Guest traffic alone cannot maintain the grant.
    pub fn renew(&self) -> Result<(), InputError> {
        self.send(GrantCommand::Renew)
    }

    /// Resolves once this worker stops accepting new input.
    pub async fn closed(&self) {
        self.outgoing.closed().await;
    }

    fn send(&self, message: GrantCommand) -> Result<(), InputError> {
        self.outgoing
            .try_send(message)
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => InputError::QueueFull,
                mpsc::error::TrySendError::Closed(_) => InputError::GrantClosed,
            })
    }

    pub async fn revoke(mut self) -> Result<(), InputError> {
        drop(self.stop.take());
        self.task
            .take()
            .ok_or(InputError::GrantClosed)?
            .await
            .map_err(|_| InputError::GrantClosed)?
    }
}

impl Drop for ControlGrant {
    fn drop(&mut self) {
        drop(self.stop.take());
    }
}

struct ActiveGrant(Arc<AtomicBool>);

impl Drop for ActiveGrant {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct Writer {
    desktop: Arc<RemoteDesktop>,
    session: Arc<Session<RemoteDesktop>>,
    portal_node: u32,
    portal_open: watch::Receiver<()>,
    capture: CaptureWatch,
    pointer_space: PointerSpace,
    active: ActiveGrant,
    disabled: Arc<AtomicBool>,
    keys: HashSet<i32>,
    buttons: HashSet<PointerButton>,
}

impl Writer {
    async fn run(
        mut self,
        mut incoming: mpsc::Receiver<GrantCommand>,
        revoked: oneshot::Receiver<()>,
    ) -> Result<(), InputError> {
        let mut portal_open = self.portal_open.clone();
        let capture = self.capture.clone();
        let revoked = async move {
            tokio::select! {
                _ = revoked => {},
                _ = portal_open.changed() => {},
                _ = capture.closed() => {},
            }
        };
        tokio::pin!(revoked);
        let mut deadline = Instant::now() + GRANT_TTL;
        let result = loop {
            let command = tokio::select! {
                biased;
                _ = &mut revoked => break Ok(()),
                _ = sleep_until(deadline) => break Ok(()),
                message = incoming.recv() => message,
            };
            if Instant::now() >= deadline {
                break Ok(());
            }
            let Some(command) = command else { break Ok(()) };
            if matches!(command, GrantCommand::Renew) {
                deadline = Instant::now() + GRANT_TTL;
                continue;
            }
            let action = async {
                match command {
                    GrantCommand::Input(input) => self.dispatch(input).await,
                    GrantCommand::ReleaseHeld => {
                        self.release_all().await.map_err(InputError::Portal)
                    }
                    GrantCommand::Renew => Ok(()),
                }
            };
            let result = tokio::select! {
                biased;
                _ = &mut revoked => break Ok(()),
                _ = sleep_until(deadline) => break Ok(()),
                command = timeout(REQUEST_TIMEOUT, action) => command,
            };
            match result {
                Ok(Ok(())) => {}
                Ok(Err(error)) => break Err(error),
                Err(_) => break Err(InputError::RequestTimeout),
            }
        };
        incoming.close();
        // Fail closed if a release could not be confirmed. Closing the portal
        // session also closes the capture and prevents another grant.
        let release = timeout(RELEASE_TIMEOUT, self.release_all()).await;
        if !matches!(release, Ok(Ok(()))) {
            self.disabled.store(true, Ordering::Release);
            let _ = timeout(RELEASE_TIMEOUT, self.session.close()).await;
        }
        drop(self.active);
        match release {
            Ok(Ok(())) => result,
            Ok(Err(error)) => Err(InputError::Portal(error)),
            Err(_) => Err(InputError::RequestTimeout),
        }
    }

    async fn dispatch(&mut self, input: Input) -> Result<(), InputError> {
        let frame = self
            .capture
            .latest()
            .filter(|frame| self.pointer_space.matches(*frame))
            .ok_or(InputError::UnverifiedCapture)?;
        let result = match input {
            Input::Move { x, y } => {
                let Some((x, y)) = self.pointer_space.position(frame, x, y) else {
                    return Ok(());
                };
                self.move_pointer(x, y).await
            }
            Input::Press { x, y, button } => {
                let Some((x, y)) = self.pointer_space.position(frame, x, y) else {
                    return Ok(());
                };
                if self.buttons.contains(&button) {
                    return Ok(());
                }
                self.move_pointer(x, y).await.map_err(InputError::Portal)?;
                if self.capture.latest() != Some(frame) {
                    return Err(InputError::UnverifiedCapture);
                }
                self.buttons.insert(button);
                self.button(button, true).await
            }
            Input::Release { button } => {
                if !self.buttons.contains(&button) {
                    return Ok(());
                }
                self.button(button, false)
                    .await
                    .map_err(InputError::Portal)?;
                self.buttons.remove(&button);
                return Ok(());
            }
            Input::Scroll { dx, dy } if dx.is_finite() && dy.is_finite() => {
                self.desktop
                    .notify_pointer_axis(
                        &self.session,
                        dx.clamp(-120.0, 120.0),
                        dy.clamp(-120.0, 120.0),
                        NotifyPointerAxisOptions::default().set_finish(true),
                    )
                    .await
            }
            Input::Scroll { .. } => return Ok(()),
            Input::Key { key, down } => {
                let Some(key) = key_symbol(&key) else {
                    return Ok(());
                };
                if down {
                    if self.keys.len() >= MAX_HELD_KEYS || !self.keys.insert(key) {
                        return Ok(());
                    }
                    self.key(key, true).await
                } else {
                    if !self.keys.contains(&key) {
                        return Ok(());
                    }
                    self.key(key, false).await.map_err(InputError::Portal)?;
                    self.keys.remove(&key);
                    return Ok(());
                }
            }
        };
        result.map_err(InputError::Portal)
    }

    async fn move_pointer(&self, x: f64, y: f64) -> ashpd::Result<()> {
        self.desktop
            .notify_pointer_motion_absolute(
                &self.session,
                self.portal_node,
                x,
                y,
                Default::default(),
            )
            .await
    }

    async fn button(&self, button: PointerButton, down: bool) -> ashpd::Result<()> {
        self.desktop
            .notify_pointer_button(
                &self.session,
                button.evdev_code(),
                key_state(down),
                Default::default(),
            )
            .await
    }

    async fn key(&self, key: i32, down: bool) -> ashpd::Result<()> {
        self.desktop
            .notify_keyboard_keysym(&self.session, key, key_state(down), Default::default())
            .await
    }

    async fn release_all(&mut self) -> ashpd::Result<()> {
        while let Some(button) = self.buttons.iter().next().copied() {
            self.button(button, false).await?;
            self.buttons.remove(&button);
        }
        while let Some(key) = self.keys.iter().next().copied() {
            self.key(key, false).await?;
            self.keys.remove(&key);
        }
        Ok(())
    }
}

fn key_state(down: bool) -> KeyState {
    if down {
        KeyState::Pressed
    } else {
        KeyState::Released
    }
}

fn key_symbol(label: &str) -> Option<i32> {
    let symbol = match label {
        "Alt" => key::Alt_L,
        "AltGraph" => key::ISO_Level3_Shift,
        "ArrowDown" => key::Down,
        "ArrowLeft" => key::Left,
        "ArrowRight" => key::Right,
        "ArrowUp" => key::Up,
        "Backspace" => key::BackSpace,
        "Control" => key::Control_L,
        "Delete" => key::Delete,
        "End" => key::End,
        "Enter" => key::Return,
        "Escape" => key::Escape,
        "Home" => key::Home,
        "Insert" => key::Insert,
        "Meta" => key::Super_L,
        "PageDown" => key::Page_Down,
        "PageUp" => key::Page_Up,
        "Shift" => key::Shift_L,
        "Tab" => key::Tab,
        "F1" => key::F1,
        "F2" => key::F2,
        "F3" => key::F3,
        "F4" => key::F4,
        "F5" => key::F5,
        "F6" => key::F6,
        "F7" => key::F7,
        "F8" => key::F8,
        "F9" => key::F9,
        "F10" => key::F10,
        "F11" => key::F11,
        "F12" => key::F12,
        _ => {
            let mut chars = label.chars();
            let (Some(ch), None) = (chars.next(), chars.next()) else {
                return None;
            };
            if ch.is_control() {
                return None;
            }
            Keysym::from_char(ch.to_ascii_lowercase()).raw()
        }
    };
    i32::try_from(symbol).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_portable_keys_without_allowing_raw_keycodes() {
        assert_eq!(key_symbol("ArrowLeft"), Some(key::Left as i32));
        assert_eq!(key_symbol("A"), key_symbol("a"));
        assert!(key_symbol("é").is_some());
        assert_eq!(key_symbol("\u{001b}"), None);
        assert_eq!(key_symbol("Unidentified"), None);
        assert_eq!(key_symbol("172"), None);
    }
}
