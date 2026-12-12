//! An attended RemoteDesktop session paired with one ScreenCast stream.

use std::fmt;
use std::os::fd::OwnedFd;
use std::sync::Arc;
use std::time::Duration;

use ashpd::desktop::remote_desktop::{DeviceType, RemoteDesktop, SelectDevicesOptions};
use ashpd::desktop::screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType};
use ashpd::desktop::{PersistMode, Session};
use ashpd::{zbus, WindowIdentifier};
use futures_util::{pin_mut, StreamExt};
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::timeout;

use crate::MonitorGeometry;
#[cfg(feature = "native-capture")]
use crate::{input::ControlContext, CaptureError, CaptureFrames, ControlGrant, InputError};

const PROMPT_TIMEOUT: Duration = Duration::from_secs(120);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const SCREENCAST_VERSION_WITH_SERIAL: u32 = 6;

#[derive(Debug)]
pub enum PortalError {
    Portal(ashpd::Error),
    TimedOut,
    SessionClosed,
    ControlDenied,
    UnsupportedMonitorPortal,
    UnverifiedMonitor,
}

impl fmt::Display for PortalError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Portal(error) => write!(output, "Wayland portal error: {error}"),
            Self::TimedOut => output.write_str("Wayland portal request timed out."),
            Self::SessionClosed => output.write_str("The Wayland portal session closed."),
            Self::ControlDenied => {
                output.write_str("The portal did not grant keyboard and pointer access.")
            }
            Self::UnsupportedMonitorPortal => output.write_str(
                "This Wayland portal cannot share a monitor with a stable PipeWire serial.",
            ),
            Self::UnverifiedMonitor => output.write_str(
                "The portal did not identify one monitor with a stable PipeWire serial.",
            ),
        }
    }
}

impl std::error::Error for PortalError {}

impl From<ashpd::Error> for PortalError {
    fn from(error: ashpd::Error) -> Self {
        Self::Portal(error)
    }
}

/// Transfer to the native PipeWire consumer. Target the connection's stream by
/// `PW_KEY_TARGET_OBJECT` with `geometry.serial()`. The portal node ID is for
/// the corresponding RemoteDesktop absolute pointer calls, not capture lookup.
pub struct PipeWireSource {
    fd: OwnedFd,
    geometry: MonitorGeometry,
    portal_node: u32,
}

impl PipeWireSource {
    pub fn into_pipewire_connection(self) -> (OwnedFd, MonitorGeometry, u32) {
        (self.fd, self.geometry, self.portal_node)
    }

    #[cfg(all(test, feature = "native-capture"))]
    pub(crate) fn fixture(fd: OwnedFd, geometry: MonitorGeometry, portal_node: u32) -> Self {
        Self {
            fd,
            geometry,
            portal_node,
        }
    }
}

/// Keeps the dedicated portal connection alive while sharing this monitor.
#[must_use]
pub struct PortalCapture {
    session: Arc<Session<RemoteDesktop>>,
    revocation: Revocation,
    source: Option<PipeWireSource>,
    #[cfg(feature = "native-capture")]
    control: Option<ControlContext>,
    #[cfg(feature = "native-capture")]
    identity: Arc<()>,
}

struct Revocation {
    task: JoinHandle<()>,
    still_open: watch::Receiver<()>,
}

impl Revocation {
    async fn subscribe(session: Arc<Session<RemoteDesktop>>) -> Result<Self, PortalError> {
        let (subscribed, ready) = oneshot::channel();
        let (keep_open, still_open) = watch::channel(());
        let task = tokio::spawn(async move {
            let signal = match session.receive_closed().await {
                Ok(signal) => signal,
                Err(error) => {
                    let _ = subscribed.send(Err(error));
                    return;
                }
            };
            if subscribed.send(Ok(())).is_ok() {
                pin_mut!(signal);
                let _ = signal.next().await;
            }
            drop(keep_open);
        });
        let revocation = Self { task, still_open };
        ready.await.map_err(|_| PortalError::SessionClosed)??;
        Ok(revocation)
    }
}

impl Drop for Revocation {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl PortalCapture {
    /// Call from a local host action that starts screen sharing. This opens the
    /// compositor dialog. No restore token is requested, used or stored.
    pub async fn request(parent: Option<&WindowIdentifier>) -> Result<Self, PortalError> {
        timeout(PROMPT_TIMEOUT, Self::request_inner(parent))
            .await
            .map_err(|_| PortalError::TimedOut)?
    }

    async fn request_inner(parent: Option<&WindowIdentifier>) -> Result<Self, PortalError> {
        // A dedicated connection ties the portal session and pending requests
        // to this object's lifetime even if the caller is cancelled.
        let connection = zbus::Connection::session()
            .await
            .map_err(ashpd::Error::from)?;
        let desktop = RemoteDesktop::with_connection(connection.clone()).await?;
        let screencast = Screencast::with_connection(connection).await?;
        let sources = screencast.available_source_types().await?;
        if screencast.version() < SCREENCAST_VERSION_WITH_SERIAL
            || !sources.contains(SourceType::MONITOR)
        {
            return Err(PortalError::UnsupportedMonitorPortal);
        }
        let devices = DeviceType::KEYBOARD | DeviceType::POINTER;
        if !desktop.available_device_types().await?.contains(devices) {
            return Err(PortalError::ControlDenied);
        }
        let cursor_mode = if screencast
            .available_cursor_modes()
            .await?
            .contains(CursorMode::EMBEDDED)
        {
            CursorMode::EMBEDDED
        } else {
            CursorMode::HIDDEN
        };
        let session = Arc::new(desktop.create_session(Default::default()).await?);
        // Subscribe before Start so compositor revocation cannot happen in
        // the gap between obtaining an approved capture and serving it.
        let revocation = Revocation::subscribe(session.clone()).await?;
        desktop
            .select_devices(
                &session,
                SelectDevicesOptions::default()
                    .set_devices(devices)
                    .set_persist_mode(PersistMode::DoNot),
            )
            .await?
            .response()?;
        // For a combined session, only RemoteDesktop sets persistence.
        screencast
            .select_sources(
                &session,
                SelectSourcesOptions::default()
                    .set_sources(SourceType::MONITOR)
                    .set_multiple(false)
                    .set_cursor_mode(cursor_mode),
            )
            .await?
            .response()?;
        let granted = desktop
            .start(&session, parent, Default::default())
            .await?
            .response()?;
        let [stream] = granted.streams() else {
            return Err(PortalError::UnverifiedMonitor);
        };
        if stream.source_type() != Some(SourceType::MONITOR) {
            return Err(PortalError::UnverifiedMonitor);
        }
        let (Some(serial), Some((width, height))) = (stream.pipewire_serial(), stream.size())
        else {
            return Err(PortalError::UnverifiedMonitor);
        };
        let geometry =
            MonitorGeometry::new(serial, width, height).ok_or(PortalError::UnverifiedMonitor)?;
        let portal_node = stream.pipe_wire_node_id();
        if portal_node == 0 || portal_node == u32::MAX {
            return Err(PortalError::UnverifiedMonitor);
        }
        let fd = screencast
            .open_pipe_wire_remote(&session, Default::default())
            .await?;
        if revocation.still_open.has_changed().is_err() {
            return Err(PortalError::SessionClosed);
        }
        Ok(Self {
            #[cfg(feature = "native-capture")]
            control: granted.devices().contains(devices).then(|| {
                ControlContext::new(
                    desktop,
                    session.clone(),
                    portal_node,
                    geometry,
                    revocation.still_open.clone(),
                )
            }),
            #[cfg(feature = "native-capture")]
            identity: Arc::new(()),
            session,
            revocation,
            source: Some(PipeWireSource {
                fd,
                geometry,
                portal_node,
            }),
        })
    }

    pub fn take_source(&mut self) -> Option<PipeWireSource> {
        if self.revocation.still_open.has_changed().is_err() {
            self.source = None;
        }
        self.source.take()
    }

    /// Start the encoder's frame source using this exact portal connection.
    #[cfg(feature = "native-capture")]
    pub fn start_frames(&mut self) -> Result<CaptureFrames, CaptureError> {
        if tokio::runtime::Handle::try_current().is_err() {
            return Err(CaptureError::new(
                "Wayland capture requires the desktop runtime.",
            ));
        }
        let source = self
            .take_source()
            .ok_or_else(|| CaptureError::new("The validated monitor is no longer available."))?;
        CaptureFrames::connect(
            source,
            self.identity.clone(),
            self.revocation.still_open.clone(),
        )
    }

    /// The desktop can call this on its explicit, local grant action after the
    /// guest's WebRTC track is displaying these native frames.
    #[cfg(feature = "native-capture")]
    pub fn approve_input(&mut self, frames: &CaptureFrames) -> Result<ControlGrant, InputError> {
        if !Arc::ptr_eq(&self.identity, &frames.identity) {
            return Err(InputError::UnverifiedCapture);
        }
        self.control
            .as_ref()
            .ok_or(InputError::GrantClosed)?
            .approve(frames.watch.clone())
    }

    #[cfg(feature = "native-capture")]
    pub fn control_available(&self) -> bool {
        self.control.is_some() && self.revocation.still_open.has_changed().is_ok()
    }

    /// Finish on either compositor revocation or the loss of its signal stream.
    pub async fn wait_until_closed(&self) {
        let mut still_open = self.revocation.still_open.clone();
        let _ = still_open.changed().await;
    }

    pub async fn close(self) -> Result<(), PortalError> {
        timeout(CLOSE_TIMEOUT, self.session.close())
            .await
            .map_err(|_| PortalError::TimedOut)??;
        Ok(())
    }
}
