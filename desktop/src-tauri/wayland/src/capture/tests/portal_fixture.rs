//! Records portal calls without granting or injecting real desktop input.

use std::collections::HashMap;

use ashpd::desktop::remote_desktop::RemoteDesktop;
use ashpd::wire::{OwnedObjectPath, OwnedVariant, Variant};
use tokio::sync::{mpsc, watch};
use tokio::time::timeout;
use zbus::{fdo, message::Header};

use super::*;
use crate::input::{ControlContext, ControlGrant, Input, InputError, PointerButton};

const PORTAL_SERVICE: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const OPERATION_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, PartialEq)]
enum Event {
    Move(u32, f64, f64),
    Button(i32, u32),
    Key(i32, u32),
}

struct RecordingPortal(mpsc::UnboundedSender<Event>);

#[zbus::interface(name = "org.freedesktop.portal.RemoteDesktop")]
impl RecordingPortal {
    #[zbus(property)]
    fn version(&self) -> u32 {
        2
    }

    async fn create_session(
        &self,
        options: HashMap<String, OwnedVariant>,
        #[zbus(header)] header: Header<'_>,
        #[zbus(connection)] connection: &zbus::Connection,
    ) -> fdo::Result<OwnedObjectPath> {
        let sender = header
            .sender()
            .unwrap()
            .as_str()
            .trim_start_matches(':')
            .replace('.', "_");
        let handle = options["handle_token"].downcast_ref::<&str>().unwrap();
        let token = options["session_handle_token"]
            .downcast_ref::<&str>()
            .unwrap();
        let request = format!("{PORTAL_PATH}/request/{sender}/{handle}");
        let session = format!("{PORTAL_PATH}/session/{sender}/{token}");
        let reply = HashMap::from([("session_handle", Variant::from(session.as_str()))]);
        connection
            .emit_signal(
                None::<()>,
                request.as_str(),
                "org.freedesktop.portal.Request",
                "Response",
                &(0u32, reply),
            )
            .await?;
        Ok(OwnedObjectPath::try_from(request).unwrap())
    }

    fn notify_pointer_motion_absolute(
        &self,
        _session: OwnedObjectPath,
        _options: HashMap<String, OwnedVariant>,
        node: u32,
        x: f64,
        y: f64,
    ) {
        let _ = self.0.send(Event::Move(node, x, y));
    }

    fn notify_pointer_button(
        &self,
        _session: OwnedObjectPath,
        _options: HashMap<String, OwnedVariant>,
        button: i32,
        state: u32,
    ) {
        let _ = self.0.send(Event::Button(button, state));
    }

    fn notify_keyboard_keysym(
        &self,
        _session: OwnedObjectPath,
        _options: HashMap<String, OwnedVariant>,
        key: i32,
        state: u32,
    ) {
        let _ = self.0.send(Event::Key(key, state));
    }
}

pub(super) struct RecordedControl {
    _service: zbus::Connection,
    control: ControlContext,
    node: u32,
    events: tokio::sync::Mutex<mpsc::UnboundedReceiver<Event>>,
}

impl RecordedControl {
    pub(super) async fn new(node: u32, serial: u64, portal_open: watch::Receiver<()>) -> Self {
        let (send, receive) = mpsc::unbounded_channel();
        let service = zbus::connection::Builder::session()
            .name(PORTAL_SERVICE)
            .serve_at(PORTAL_PATH, RecordingPortal(send))
            .build()
            .await
            .unwrap();
        let desktop = RemoteDesktop::with_connection(zbus::Connection::session().await.unwrap())
            .await
            .unwrap();
        let session = timeout(
            OPERATION_TIMEOUT,
            desktop.create_session(Default::default()),
        )
        .await
        .unwrap()
        .unwrap();
        let geometry = MonitorGeometry::new(serial, 320, 240).unwrap();
        Self {
            _service: service,
            control: ControlContext::new(desktop, Arc::new(session), node, geometry, portal_open),
            node,
            events: tokio::sync::Mutex::new(receive),
        }
    }

    async fn event(&self) -> Event {
        timeout(OPERATION_TIMEOUT, self.events.lock().await.recv())
            .await
            .unwrap()
            .unwrap()
    }

    pub(super) async fn hold_inputs(&self, frames: &CaptureFrames) -> ControlGrant {
        let grant = self.control.approve(frames.watch.clone()).unwrap();
        assert!(matches!(
            self.control.approve(frames.watch.clone()),
            Err(InputError::GrantActive)
        ));
        grant
            .input(Input::Move {
                x: f64::NAN,
                y: 0.0,
            })
            .unwrap();
        grant
            .input(Input::Key {
                key: "172".to_owned(),
                down: true,
            })
            .unwrap();
        grant
            .input(Input::Press {
                x: 0.5,
                y: 0.5,
                button: PointerButton::Primary,
            })
            .unwrap();
        grant
            .input(Input::Key {
                key: "Enter".to_owned(),
                down: true,
            })
            .unwrap();
        assert_eq!(self.event().await, Event::Move(self.node, 159.5, 119.5));
        assert_eq!(self.event().await, Event::Button(0x110, 1));
        assert_eq!(
            self.event().await,
            Event::Key(xkeysym::key::Return as i32, 1)
        );
        grant
    }

    pub(super) async fn expect_release(&self, grant: ControlGrant) {
        timeout(OPERATION_TIMEOUT, grant.closed()).await.unwrap();
        assert!(matches!(grant.renew(), Err(InputError::GrantClosed)));
        grant.revoke().await.unwrap();
        self.releases_received().await;
    }

    pub(super) async fn revoke_while_live(&self, grant: ControlGrant) {
        grant.revoke().await.unwrap();
        self.releases_received().await;
    }

    async fn releases_received(&self) {
        assert_eq!(self.event().await, Event::Button(0x110, 0));
        assert_eq!(
            self.event().await,
            Event::Key(xkeysym::key::Return as i32, 0)
        );
    }
}
