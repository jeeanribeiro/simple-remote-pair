//! OS input injection on a dedicated thread.
//!
//! `enigo` is not `Send` on every platform and some backends want a single
//! owning thread, so the injector runs on its own std thread and receives
//! commands over a channel. Normalized coordinates are converted to pixels
//! here, against the primary display size.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::Arc;
use std::thread;

use enigo::{Axis, Button, Coordinate, Direction, Enigo, Keyboard, Mouse, Settings};

use crate::keymap::{map_key, MappedKey};
use crate::protocol::{InputEvent, MouseButton};

#[cfg(target_os = "linux")]
pub(crate) fn is_wayland_session() -> bool {
    let set = |name| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    set("WAYLAND_DISPLAY")
        || set("WAYLAND_SOCKET")
        || std::env::var("XDG_SESSION_TYPE").is_ok_and(|name| name.eq_ignore_ascii_case("wayland"))
}

pub enum InjectCmd {
    /// Normalized [0, 1] coordinates.
    Move {
        x: f64,
        y: f64,
    },
    Button {
        button: MouseButton,
        down: bool,
    },
    /// Whole wheel notches; positive dy scrolls up.
    Scroll {
        dx: i32,
        dy: i32,
    },
    Key {
        key: String,
        down: bool,
    },
}

struct QueuedInput {
    command: InjectCmd,
    grant: Option<Arc<AtomicBool>>,
}

#[derive(Clone)]
pub struct Injector {
    tx: Option<Sender<QueuedInput>>,
    grant: Option<Arc<AtomicBool>>,
}

impl Injector {
    /// Spawn the injector thread. Returns a disabled injector (view-only) if the
    /// backend can't initialize (e.g. headless CI, missing permissions).
    pub fn spawn() -> Self {
        // An X11 backend can appear available through XWayland without being
        // aligned with compositor capture. Keep all host modes view-only in
        // that environment until the portal owns both capture and control.
        #[cfg(target_os = "linux")]
        if is_wayland_session() {
            return Self::disabled();
        }

        let (tx, rx) = mpsc::channel::<QueuedInput>();
        let ready = match Enigo::new(&Settings::default()) {
            Ok(mut enigo) => thread::Builder::new()
                .name("srp-injector".into())
                .spawn(move || run(&mut enigo, rx))
                .is_ok(),
            Err(_) => false,
        };
        Injector {
            tx: if ready { Some(tx) } else { None },
            grant: None,
        }
    }

    /// A disabled injector reports unavailable and drops every command.
    #[cfg(any(target_os = "linux", test))]
    fn disabled() -> Self {
        Injector {
            tx: None,
            grant: None,
        }
    }

    #[cfg(test)]
    pub fn disabled_for_tests() -> Self {
        Self::disabled()
    }

    #[cfg(test)]
    pub(crate) fn recording_for_tests() -> (Self, impl Fn() -> Vec<InjectCmd>) {
        let (tx, rx) = mpsc::channel();
        let injector = Self {
            tx: Some(tx),
            grant: None,
        };
        (injector, move || {
            rx.try_iter().filter_map(QueuedInput::allowed).collect()
        })
    }

    pub fn available(&self) -> bool {
        self.tx.is_some()
    }

    pub fn send(&self, cmd: InjectCmd) {
        if let Some(tx) = &self.tx {
            // A release paired with a previously executed press still has to
            // run if the grant is revoked while the release is queued.
            let release = matches!(
                &cmd,
                InjectCmd::Key { down: false, .. } | InjectCmd::Button { down: false, .. }
            );
            let _ = tx.send(QueuedInput {
                command: cmd,
                grant: if release { None } else { self.grant.clone() },
            });
        }
    }

    /// Commands already in the injector queue still need a live online grant.
    pub(crate) fn with_grant(&self, grant: Arc<AtomicBool>) -> Self {
        Self {
            tx: self.tx.clone(),
            grant: Some(grant),
        }
    }
}

impl QueuedInput {
    fn allowed(self) -> Option<InjectCmd> {
        if self
            .grant
            .is_some_and(|grant| !grant.load(Ordering::Acquire))
        {
            return None;
        }
        Some(self.command)
    }
}

/// Track state held by one approved guest so it can be released on handoff.
#[derive(Default)]
pub(crate) struct HeldInputs {
    keys: HashSet<String>,
    buttons: HashSet<MouseButton>,
    wheel_remainder: (f64, f64),
}

impl HeldInputs {
    pub(crate) fn can_hold(&self, event: &InputEvent) -> bool {
        const MAX_KEYS: usize = 32;
        match event {
            InputEvent::Key { key, down: true } => {
                self.keys.len() < MAX_KEYS || self.keys.contains(key)
            }
            _ => true,
        }
    }

    pub(crate) fn forward(&mut self, injector: &Injector, event: InputEvent) {
        match event {
            InputEvent::Move { x, y } => injector.send(InjectCmd::Move { x, y }),
            InputEvent::Down { x, y, button } => {
                injector.send(InjectCmd::Move { x, y });
                injector.send(InjectCmd::Button { button, down: true });
                self.buttons.insert(button);
            }
            InputEvent::Up { button } => {
                injector.send(InjectCmd::Button {
                    button,
                    down: false,
                });
                self.buttons.remove(&button);
            }
            InputEvent::Wheel { dx, dy } => {
                let (rx, ry) = &mut self.wheel_remainder;
                *rx += dx.clamp(-25.0, 25.0);
                *ry += dy.clamp(-25.0, 25.0);
                let nx = rx.trunc();
                let ny = ry.trunc();
                if nx != 0.0 || ny != 0.0 {
                    *rx -= nx;
                    *ry -= ny;
                    injector.send(InjectCmd::Scroll {
                        dx: nx as i32,
                        dy: ny as i32,
                    });
                }
            }
            InputEvent::Key { key, down } => {
                injector.send(InjectCmd::Key {
                    key: key.clone(),
                    down,
                });
                if down {
                    self.keys.insert(key);
                } else {
                    self.keys.remove(&key);
                }
            }
        }
    }

    pub(crate) fn release(&mut self, injector: &Injector) {
        for key in self.keys.drain() {
            injector.send(InjectCmd::Key { key, down: false });
        }
        for button in self.buttons.drain() {
            injector.send(InjectCmd::Button {
                button,
                down: false,
            });
        }
        self.wheel_remainder = (0.0, 0.0);
    }
}

fn run(enigo: &mut Enigo, rx: mpsc::Receiver<QueuedInput>) {
    let mut size = enigo.main_display().unwrap_or((1, 1));
    let mut since_refresh = 0u32;

    while let Ok(queued) = rx.recv() {
        let Some(cmd) = queued.allowed() else {
            continue;
        };
        // Refresh the display size occasionally so resolution changes are picked
        // up without querying on every single move.
        since_refresh += 1;
        if since_refresh >= 240 {
            since_refresh = 0;
            if let Ok(s) = enigo.main_display() {
                size = s;
            }
        }

        match cmd {
            InjectCmd::Move { x, y } => {
                let (px, py) = to_pixels(x, y, size);
                let _ = enigo.move_mouse(px, py, Coordinate::Abs);
            }
            InjectCmd::Button { button, down } => {
                let _ = enigo.button(map_button(button), direction(down));
            }
            InjectCmd::Scroll { dx, dy } => {
                if dx != 0 {
                    let _ = enigo.scroll(dx, Axis::Horizontal);
                }
                if dy != 0 {
                    // enigo scrolls down for positive; our notches are up-positive.
                    let _ = enigo.scroll(-dy, Axis::Vertical);
                }
            }
            InjectCmd::Key { key, down } => match map_key(&key) {
                Some(MappedKey::Toggle(k)) => {
                    let _ = enigo.key(k, direction(down));
                }
                // Text keys only inject on press; releasing them is a no-op.
                Some(MappedKey::Text(text)) if down => {
                    let _ = enigo.text(&text);
                }
                _ => {}
            },
        }
    }
}

fn to_pixels(x: f64, y: f64, (w, h): (i32, i32)) -> (i32, i32) {
    let px = (x * f64::from((w - 1).max(0))).round() as i32;
    let py = (y * f64::from((h - 1).max(0))).round() as i32;
    (px, py)
}

fn map_button(button: MouseButton) -> Button {
    match button {
        1 => Button::Middle,
        2 => Button::Right,
        _ => Button::Left,
    }
}

fn direction(down: bool) -> Direction {
    if down {
        Direction::Press
    } else {
        Direction::Release
    }
}
