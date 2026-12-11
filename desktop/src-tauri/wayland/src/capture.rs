//! Capture CPU-mappable frames from the exact portal-selected PipeWire node.

use std::cell::RefCell;
use std::collections::HashMap;
use std::fmt;
use std::io::Cursor;
use std::mem::size_of;
use std::rc::Rc;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use pipewire as pw;
use pw::properties::properties;
use pw::spa::buffer::meta::{MetaVideoCrop, MetaVideoTransform, MetaVideoTransformValue};
use pw::spa::buffer::{ChunkFlags, DataType};
use pw::spa::param::format::{FormatProperties, MediaSubtype, MediaType};
use pw::spa::param::video::{VideoFormat, VideoInfoRaw, VideoInterlaceMode};
use pw::spa::param::{self, ParamType};
use pw::spa::pod::{object, property, Object, Pod, Property, Value};
use pw::spa::utils::{Direction, Fraction, Rectangle, SpaTypes};
use pw::spa::{self, sys};
use pw::stream::{StreamBox, StreamFlags, StreamState};
use pw::types::ObjectType;
use tokio::sync::watch;

use crate::{portal::PipeWireSource, CaptureFrame, MonitorGeometry};

const START_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_DIMENSION: u32 = 4096;
const MAX_PIXELS: u32 = 4096 * 2160;

#[derive(Debug, Clone)]
pub struct CaptureError(Arc<str>);

impl CaptureError {
    pub(crate) fn new(message: impl Into<Arc<str>>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for CaptureError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(output)
    }
}

impl std::error::Error for CaptureError {}

/// Packed, opaque RGBA pixels from the verified full frame. This owns its
/// memory and does not pin a PipeWire buffer after return to the compositor.
pub struct NativeFrame {
    metadata: CaptureFrame,
    rgba: Vec<u8>,
}

impl NativeFrame {
    pub fn size(&self) -> (u32, u32) {
        self.metadata.pixel_size
    }

    pub fn rgba(&self) -> &[u8] {
        &self.rgba
    }
}

enum CaptureStatus {
    Pending,
    Frame(Arc<NativeFrame>),
    Closed(CaptureError),
}

#[derive(Clone)]
pub(crate) struct CaptureWatch(watch::Receiver<CaptureStatus>);

impl CaptureWatch {
    pub(crate) fn latest(&self) -> Option<CaptureFrame> {
        match &*self.0.borrow() {
            CaptureStatus::Frame(frame) => Some(frame.metadata),
            _ => None,
        }
    }

    pub(crate) async fn closed(mut self) {
        while !matches!(*self.0.borrow_and_update(), CaptureStatus::Closed(_)) {
            if self.0.changed().await.is_err() {
                break;
            }
        }
    }
}

/// One native capture. The receiver retains only the newest frame, allowing
/// an encoder to fall behind without accumulating queued screen data.
#[must_use]
pub struct CaptureFrames {
    pub(crate) identity: Arc<()>,
    pub(crate) watch: CaptureWatch,
    stop: pw::channel::Sender<()>,
    status: Arc<watch::Sender<CaptureStatus>>,
    portal_watcher: tokio::task::JoinHandle<()>,
}

impl CaptureFrames {
    pub(crate) fn connect(
        source: PipeWireSource,
        identity: Arc<()>,
        mut portal_open: watch::Receiver<()>,
    ) -> Result<Self, CaptureError> {
        let (sender, receiver) = watch::channel(CaptureStatus::Pending);
        let status = Arc::new(sender);
        let (stop, stop_receiver) = pw::channel::channel();
        let capture_status = status.clone();
        thread::Builder::new()
            .name("screeninvite-pipewire".into())
            .spawn(move || {
                // This guard also invalidates the frame if PipeWire unwinds.
                let _on_exit = TerminalStatus(capture_status.clone());
                if let Err(error) = run(source, stop_receiver, &capture_status) {
                    close_status(&capture_status, error);
                }
            })
            .map_err(|error| {
                CaptureError::new(format!("Cannot start PipeWire capture: {error}"))
            })?;

        let monitor = status.clone();
        let stop_on_portal_close = stop.clone();
        let portal_watcher = tokio::spawn(async move {
            let _ = portal_open.changed().await;
            close_status(&monitor, CaptureError::new("The Wayland portal closed."));
            let _ = stop_on_portal_close.send(());
        });
        Ok(Self {
            identity,
            watch: CaptureWatch(receiver),
            status,
            stop,
            portal_watcher,
        })
    }

    pub async fn next_frame(&mut self) -> Result<Arc<NativeFrame>, CaptureError> {
        loop {
            if let CaptureStatus::Closed(error) = &*self.watch.0.borrow() {
                return Err(error.clone());
            }
            self.watch
                .0
                .changed()
                .await
                .map_err(|_| CaptureError::new("The PipeWire frame producer stopped."))?;
            match &*self.watch.0.borrow_and_update() {
                CaptureStatus::Frame(frame) => return Ok(frame.clone()),
                CaptureStatus::Closed(error) => return Err(error.clone()),
                CaptureStatus::Pending => {}
            }
        }
    }

    #[cfg(feature = "localhost-bridge")]
    pub(crate) fn take_latest(&mut self) -> Option<Arc<NativeFrame>> {
        if !self.watch.0.has_changed().ok()? {
            return None;
        }
        match &*self.watch.0.borrow_and_update() {
            CaptureStatus::Frame(frame) => Some(frame.clone()),
            _ => None,
        }
    }
}

impl Drop for CaptureFrames {
    fn drop(&mut self) {
        close_status(&self.status, CaptureError::new("Capture was stopped."));
        let _ = self.stop.send(());
        self.portal_watcher.abort();
    }
}

struct TerminalStatus(Arc<watch::Sender<CaptureStatus>>);

#[cfg(all(test, feature = "localhost-bridge"))]
pub(crate) struct SyntheticSource(Arc<watch::Sender<CaptureStatus>>);

#[cfg(all(test, feature = "localhost-bridge"))]
impl SyntheticSource {
    pub(crate) fn open() -> (Self, CaptureFrames) {
        let (status, receiver) = watch::channel(CaptureStatus::Pending);
        let status = Arc::new(status);
        let (stop, _) = pw::channel::channel();
        let frames = CaptureFrames {
            identity: Arc::new(()),
            watch: CaptureWatch(receiver),
            stop,
            status: status.clone(),
            portal_watcher: tokio::spawn(std::future::pending()),
        };
        (Self(status), frames)
    }

    pub(crate) fn frame(&self, color: [u8; 4]) {
        self.0
            .send_replace(CaptureStatus::Frame(Arc::new(NativeFrame {
                metadata: CaptureFrame {
                    serial: 1,
                    pixel_size: (2, 2),
                    full_upright_frame: true,
                },
                rgba: color.repeat(4),
            })));
    }

    pub(crate) fn close(&self) {
        close_status(&self.0, CaptureError::new("The synthetic monitor closed."));
    }
}

impl Drop for TerminalStatus {
    fn drop(&mut self) {
        close_status(
            &self.0,
            CaptureError::new("The PipeWire frame producer stopped."),
        );
    }
}

fn close_status(status: &watch::Sender<CaptureStatus>, reason: CaptureError) {
    status.send_if_modified(|current| {
        if matches!(*current, CaptureStatus::Closed(_)) {
            return false;
        }
        *current = CaptureStatus::Closed(reason);
        true
    });
}

fn stop_capture(
    status: &watch::Sender<CaptureStatus>,
    main_loop: &pw::main_loop::MainLoopRc,
    reason: &'static str,
) {
    close_status(status, CaptureError::new(reason));
    main_loop.quit();
}

#[derive(Default)]
struct Graph {
    source_seen: bool,
    capture_node: Option<u32>,
    links: HashMap<u32, (Option<u32>, u32)>,
}

impl Graph {
    fn contains_wrong_link(&self, source: u32) -> bool {
        self.links
            .values()
            .any(|&(output, input)| Some(input) == self.capture_node && output != Some(source))
    }

    fn verified(&self, source: u32) -> bool {
        self.source_seen
            && !self.contains_wrong_link(source)
            && self
                .links
                .values()
                .any(|&(output, input)| Some(input) == self.capture_node && output == Some(source))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Format {
    width: u32,
    height: u32,
    blue_first: bool,
}

impl Format {
    fn parse(pod: &Pod) -> Option<Self> {
        if param::format_utils::parse_format(pod).ok()? != (MediaType::Video, MediaSubtype::Raw) {
            return None;
        }
        let mut info = VideoInfoRaw::new();
        info.parse(pod).ok()?;
        let size = info.size();
        let aspect = info.pixel_aspect_ratio();
        if size.width < 2
            || size.height < 2
            || size.width > MAX_DIMENSION
            || size.height > MAX_DIMENSION
            || size.width * size.height > MAX_PIXELS
            || info.interlace_mode() != VideoInterlaceMode::Progressive
            || aspect.num != aspect.denom
        {
            return None;
        }
        let blue_first = match info.format() {
            VideoFormat::BGRx | VideoFormat::BGRA => true,
            VideoFormat::RGBx | VideoFormat::RGBA => false,
            _ => return None,
        };
        Some(Self {
            width: size.width,
            height: size.height,
            blue_first,
        })
    }

    fn read(
        self,
        buffer: &mut pw::buffer::Buffer<'_>,
        geometry: MonitorGeometry,
    ) -> Option<NativeFrame> {
        let crop = buffer.find_meta::<MetaVideoCrop>()?.meta_region();
        let position = crop.position();
        let size = crop.size();
        let full_crop = if crop.is_valid() {
            position.x == 0
                && position.y == 0
                && size.width == self.width
                && size.height == self.height
        } else {
            size.width == 0 && size.height == 0
        };
        if !full_crop
            || buffer.find_meta::<MetaVideoTransform>()?.transform()
                != MetaVideoTransformValue::NONE
        {
            return None;
        }
        let metadata = CaptureFrame {
            serial: geometry.serial(),
            pixel_size: (self.width, self.height),
            full_upright_frame: true,
        };
        geometry.bind(metadata)?;
        let [data] = buffer.datas_mut() else {
            return None;
        };
        if !matches!(data.type_(), DataType::MemFd | DataType::MemPtr)
            || data.as_raw().chunk.is_null()
        {
            return None;
        }
        let chunk = data.chunk();
        if chunk.flags().contains(ChunkFlags::CORRUPTED) {
            return None;
        }
        let offset = chunk.offset() as usize;
        let end = offset.checked_add(chunk.size() as usize)?;
        let stride = usize::try_from(chunk.stride()).ok()?;
        let packed = self.copy_pixels(data.data()?.get(offset..end)?, stride)?;
        Some(NativeFrame {
            metadata,
            rgba: packed,
        })
    }

    fn copy_pixels(self, bytes: &[u8], stride: usize) -> Option<Vec<u8>> {
        let row_bytes = self.width as usize * 4;
        if stride < row_bytes
            || bytes.len()
                < stride
                    .checked_mul(self.height as usize - 1)?
                    .checked_add(row_bytes)?
        {
            return None;
        }
        let mut rgba = Vec::with_capacity(row_bytes * self.height as usize);
        for row in bytes.chunks(stride).take(self.height as usize) {
            rgba.extend_from_slice(&row[..row_bytes]);
        }
        for pixel in rgba.chunks_exact_mut(4) {
            if self.blue_first {
                pixel.swap(0, 2);
            }
            pixel[3] = 255;
        }
        Some(rgba)
    }
}

fn run(
    source: PipeWireSource,
    stop: pw::channel::Receiver<()>,
    status: &Arc<watch::Sender<CaptureStatus>>,
) -> Result<(), CaptureError> {
    let (fd, geometry, portal_node) = source.into_pipewire_connection();
    let serial = geometry.serial();
    pw::init();
    let main_loop = pw::main_loop::MainLoopRc::new(None).map_err(pipewire_error)?;
    let context = pw::context::ContextRc::new(&main_loop, None).map_err(pipewire_error)?;
    let core = context.connect_fd_rc(fd, None).map_err(pipewire_error)?;
    let registry = core.get_registry().map_err(pipewire_error)?;
    let graph = Rc::new(RefCell::new(Graph::default()));

    let _stop = stop.attach(main_loop.loop_(), {
        let main_loop = main_loop.clone();
        move |_| main_loop.quit()
    });
    let start_timer = main_loop.loop_().add_timer({
        let status = status.clone();
        let main_loop = main_loop.clone();
        move |_| {
            if matches!(*status.borrow(), CaptureStatus::Pending) {
                stop_capture(
                    &status,
                    &main_loop,
                    "PipeWire did not produce a verified monitor frame.",
                );
            }
        }
    });
    start_timer
        .update_timer(Some(START_TIMEOUT), None)
        .into_result()
        .map_err(|_| CaptureError::new("Cannot set the PipeWire startup timeout."))?;
    let _core_events = core
        .add_listener_local()
        .error({
            let status = status.clone();
            let main_loop = main_loop.clone();
            move |_, _, _, _| {
                stop_capture(
                    &status,
                    &main_loop,
                    "PipeWire disconnected or rejected the capture.",
                )
            }
        })
        .register();

    let _registry_events = registry
        .add_listener_local()
        .global({
            let graph = graph.clone();
            let status = status.clone();
            let main_loop = main_loop.clone();
            move |object| {
                let Some(props) = object.props else { return };
                let mut graph = graph.borrow_mut();
                if object.type_ == ObjectType::Node && object.id == portal_node {
                    graph.source_seen = props
                        .get(*pw::keys::OBJECT_SERIAL)
                        .and_then(|value| value.parse().ok())
                        == Some(serial);
                    if !graph.source_seen {
                        stop_capture(
                            &status,
                            &main_loop,
                            "The PipeWire monitor identity changed.",
                        );
                    }
                } else if object.type_ == ObjectType::Link {
                    if let Some(input) = props
                        .get(*pw::keys::LINK_INPUT_NODE)
                        .and_then(|value| value.parse().ok())
                    {
                        let output = props
                            .get(*pw::keys::LINK_OUTPUT_NODE)
                            .and_then(|value| value.parse().ok());
                        graph.links.insert(object.id, (output, input));
                    }
                    if graph.contains_wrong_link(portal_node) {
                        stop_capture(&status, &main_loop, "PipeWire linked a different monitor.");
                    }
                }
            }
        })
        .global_remove({
            let graph = graph.clone();
            let status = status.clone();
            let main_loop = main_loop.clone();
            move |id| {
                let mut graph = graph.borrow_mut();
                let link_was_removed = graph.links.remove(&id).is_some();
                if id == portal_node
                    || (link_was_removed
                        && !graph.verified(portal_node)
                        && matches!(*status.borrow(), CaptureStatus::Frame(_)))
                {
                    stop_capture(
                        &status,
                        &main_loop,
                        "The verified PipeWire stream was removed.",
                    );
                }
            }
        })
        .register();

    let stream = StreamBox::new(
        &core,
        "ScreenInvite monitor",
        properties! {
            *pw::keys::MEDIA_TYPE => "Video",
            *pw::keys::MEDIA_CATEGORY => "Capture",
            *pw::keys::MEDIA_ROLE => "Screen",
            *pw::keys::TARGET_OBJECT => serial.to_string(),
            *pw::keys::NODE_DONT_RECONNECT => "true",
            "node.dont-fallback" => "true",
            "node.dont-move" => "true",
        },
    )
    .map_err(pipewire_error)?;
    let _stream_events = stream
        .add_local_listener_with_user_data(None::<Format>)
        .state_changed({
            let graph = graph.clone();
            let status = status.clone();
            let main_loop = main_loop.clone();
            move |stream, _, previous, next| {
                graph.borrow_mut().capture_node = Some(stream.node_id());
                if matches!(next, StreamState::Error(_))
                    || (previous == StreamState::Streaming && next != StreamState::Streaming)
                {
                    stop_capture(
                        &status,
                        &main_loop,
                        "The PipeWire stream stopped or disconnected.",
                    );
                }
            }
        })
        .param_changed({
            let status = status.clone();
            let main_loop = main_loop.clone();
            move |stream, format, id, pod| {
                if id != ParamType::Format.as_raw() {
                    return;
                }
                let next = pod.and_then(Format::parse);
                if *format == next {
                    return;
                }
                if next.is_none() || (format.is_some() && *format != next) {
                    stop_capture(
                        &status,
                        &main_loop,
                        "The PipeWire frame format changed or is unsupported.",
                    );
                    return;
                }
                *format = next;
                if configure_buffers(stream).is_err() {
                    stop_capture(
                        &status,
                        &main_loop,
                        "PipeWire did not accept buffer and geometry metadata.",
                    );
                }
            }
        })
        .process({
            let graph = graph.clone();
            let status = status.clone();
            let main_loop = main_loop.clone();
            move |stream, format| {
                let Some(mut buffer) = stream.dequeue_buffer() else {
                    return;
                };
                if !graph.borrow().verified(portal_node) {
                    return;
                }
                let Some(frame) = format.and_then(|format| format.read(&mut buffer, geometry))
                else {
                    stop_capture(
                        &status,
                        &main_loop,
                        "PipeWire did not verify the full upright monitor frame.",
                    );
                    return;
                };
                status.send_if_modified(|current| {
                    if matches!(*current, CaptureStatus::Closed(_)) {
                        return false;
                    }
                    *current = CaptureStatus::Frame(Arc::new(frame));
                    true
                });
            }
        })
        .register()
        .map_err(pipewire_error)?;

    let format = encode_pod(format_choices())?;
    let format = Pod::from_bytes(&format).ok_or_else(invalid_parameters)?;
    stream
        .connect(
            Direction::Input,
            None,
            StreamFlags::AUTOCONNECT | StreamFlags::MAP_BUFFERS,
            &mut [format],
        )
        .map_err(pipewire_error)?;
    main_loop.run();
    Ok(())
}

fn format_choices() -> Object {
    object!(
        SpaTypes::ObjectParamFormat,
        ParamType::EnumFormat,
        property!(FormatProperties::MediaType, Id, MediaType::Video),
        property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        property!(
            FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            VideoFormat::BGRx,
            VideoFormat::BGRx,
            VideoFormat::BGRA,
            VideoFormat::RGBx,
            VideoFormat::RGBA
        ),
        property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            Rectangle {
                width: 1920,
                height: 1080
            },
            Rectangle {
                width: 2,
                height: 2
            },
            Rectangle {
                width: MAX_DIMENSION,
                height: MAX_DIMENSION
            }
        ),
        property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            Fraction { num: 30, denom: 1 },
            Fraction { num: 0, denom: 1 },
            Fraction { num: 60, denom: 1 }
        ),
    )
}

fn configure_buffers(stream: &pw::stream::Stream) -> Result<(), CaptureError> {
    let buffers = encode_pod(Object {
        type_: SpaTypes::ObjectParamBuffers.as_raw(),
        id: ParamType::Buffers.as_raw(),
        properties: vec![Property::new(
            sys::SPA_PARAM_BUFFERS_dataType,
            Value::Int((1 << sys::SPA_DATA_MemFd) | (1 << sys::SPA_DATA_MemPtr)),
        )],
    })?;
    let crop = encode_metadata(sys::SPA_META_VideoCrop, size_of::<sys::spa_meta_region>())?;
    let transform = encode_metadata(
        sys::SPA_META_VideoTransform,
        size_of::<sys::spa_meta_videotransform>(),
    )?;
    let mut params = [
        Pod::from_bytes(&buffers).ok_or_else(invalid_parameters)?,
        Pod::from_bytes(&crop).ok_or_else(invalid_parameters)?,
        Pod::from_bytes(&transform).ok_or_else(invalid_parameters)?,
    ];
    stream.update_params(&mut params).map_err(pipewire_error)
}

fn encode_metadata(kind: u32, size: usize) -> Result<Vec<u8>, CaptureError> {
    encode_pod(Object {
        type_: SpaTypes::ObjectParamMeta.as_raw(),
        id: ParamType::Meta.as_raw(),
        properties: vec![
            Property::new(sys::SPA_PARAM_META_type, Value::Id(spa::utils::Id(kind))),
            Property::new(sys::SPA_PARAM_META_size, Value::Int(size as i32)),
        ],
    })
}

fn encode_pod(object: Object) -> Result<Vec<u8>, CaptureError> {
    spa::pod::serialize::PodSerializer::serialize(Cursor::new(Vec::new()), &Value::Object(object))
        .map(|(bytes, _)| bytes.into_inner())
        .map_err(|_| invalid_parameters())
}

fn invalid_parameters() -> CaptureError {
    CaptureError::new("Invalid PipeWire buffer parameters.")
}

fn pipewire_error(error: pw::Error) -> CaptureError {
    CaptureError::new(format!("PipeWire: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixStream;
    use std::process::{Child, Command, Stdio};

    mod portal_fixture;

    #[test]
    fn graph_rejects_missing_source_and_unexpected_link() {
        let mut graph = Graph {
            source_seen: false,
            capture_node: Some(5),
            ..Graph::default()
        };
        graph.links.insert(21, (Some(12), 5));
        assert!(!graph.verified(12));
        graph.source_seen = true;
        assert!(graph.verified(12));
        graph.links.insert(22, (Some(13), 5));
        assert!(!graph.verified(12));
        graph.links.remove(&22);
        graph.links.remove(&21);
        assert!(!graph.verified(12));
    }

    #[test]
    fn unpack_strided_bgrx_and_reject_short_frames() {
        let format = Format {
            width: 2,
            height: 2,
            blue_first: true,
        };
        let sample = [1, 2, 3, 0, 4, 5, 6, 0, 0, 0, 7, 8, 9, 0, 10, 11, 12, 0];
        assert_eq!(
            format.copy_pixels(&sample, 10).unwrap(),
            [3, 2, 1, 255, 6, 5, 4, 255, 9, 8, 7, 255, 12, 11, 10, 255]
        );
        assert!(format.copy_pixels(&sample, 4).is_none());
        assert!(format.copy_pixels(&sample[..17], 10).is_none());
    }

    struct Fixture(Child);

    impl Fixture {
        fn start(rotate: bool) -> (Self, u32) {
            let fixture_path = std::env::var_os("SCREENINVITE_PIPEWIRE_FIXTURE")
                .expect("set SCREENINVITE_PIPEWIRE_FIXTURE to the compiled test producer");
            let mut command = Command::new(fixture_path);
            if rotate {
                command.arg("rotate");
            }
            let mut fixture = Self(command.stdout(Stdio::piped()).spawn().unwrap());
            let stdout = fixture.0.stdout.take().unwrap();
            let (output, ready) = std::sync::mpsc::channel();
            thread::spawn(move || {
                let line = BufReader::new(stdout).lines().next();
                let _ = output.send(line);
            });
            let node = ready
                .recv_timeout(Duration::from_secs(4))
                .unwrap()
                .unwrap()
                .unwrap()
                .parse()
                .unwrap();
            (fixture, node)
        }

        fn stop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            self.stop();
        }
    }

    fn serial_of(node: u32) -> u64 {
        pw::init();
        let main_loop = pw::main_loop::MainLoopRc::new(None).unwrap();
        let context = pw::context::ContextRc::new(&main_loop, None).unwrap();
        let core = context.connect_rc(None).unwrap();
        let registry = core.get_registry().unwrap();
        let serial = Rc::new(Cell::new(None));
        let _listener = registry
            .add_listener_local()
            .global({
                let serial = serial.clone();
                let main_loop = main_loop.clone();
                move |global| {
                    if global.type_ == ObjectType::Node && global.id == node {
                        serial.set(
                            global
                                .props
                                .and_then(|props| props.get(*pw::keys::OBJECT_SERIAL))
                                .and_then(|serial| serial.parse().ok()),
                        );
                        main_loop.quit();
                    }
                }
            })
            .register();
        let timer = main_loop.loop_().add_timer({
            let main_loop = main_loop.clone();
            move |_| main_loop.quit()
        });
        timer
            .update_timer(Some(Duration::from_secs(4)), None)
            .into_result()
            .unwrap();
        main_loop.run();
        serial.get().expect("fixture object serial")
    }

    fn capture_fixture(node: u32, serial: u64, portal_open: watch::Receiver<()>) -> CaptureFrames {
        let socket = std::env::var_os("SCREENINVITE_PIPEWIRE_TEST_SOCKET")
            .expect("set SCREENINVITE_PIPEWIRE_TEST_SOCKET to the private daemon socket");
        let fd = UnixStream::connect(socket).unwrap().into();
        let geometry = MonitorGeometry::new(serial, 320, 240).unwrap();
        CaptureFrames::connect(
            PipeWireSource::fixture(fd, geometry, node),
            Arc::new(()),
            portal_open,
        )
        .unwrap()
    }

    #[tokio::test]
    #[ignore = "requires compiled producer and a private PipeWire daemon with a session manager"]
    async fn captures_exact_fixture_and_revokes_on_source_removal_or_invalid_rotation() {
        assert_eq!(
            std::env::var("SCREENINVITE_TEST_PRIVATE_DBUS").as_deref(),
            Ok("1")
        );
        let (_portal, portal_open) = watch::channel(());
        let (mut fixture, node) = Fixture::start(false);
        let serial = serial_of(node);
        let mut wrong = capture_fixture(node, serial + 1, portal_open.clone());
        let wrong_source = tokio::time::timeout(START_TIMEOUT, wrong.next_frame())
            .await
            .unwrap();
        assert!(
            matches!(wrong_source, Err(error) if error.to_string().contains("identity changed"))
        );

        let mut capture = capture_fixture(node, serial, portal_open.clone());
        let result =
            tokio::time::timeout(START_TIMEOUT + Duration::from_secs(1), capture.next_frame())
                .await
                .unwrap();
        let frame = result.unwrap();
        assert_eq!(frame.size(), (320, 240));
        assert_eq!(frame.rgba().len(), 320 * 240 * 4);
        assert_eq!(&frame.rgba()[..4], &[0x99, 0x66, 0x11, 255]);
        let control = portal_fixture::RecordedControl::new(node, serial, portal_open.clone()).await;
        let grant = control.hold_inputs(&capture).await;
        control.revoke_while_live(grant).await;
        let grant = control.hold_inputs(&capture).await;
        fixture.stop();
        tokio::time::timeout(Duration::from_secs(3), capture.watch.clone().closed())
            .await
            .unwrap();
        assert!(capture.watch.latest().is_none());
        control.expect_release(grant).await;

        let (_rotated, node) = Fixture::start(true);
        let mut capture = capture_fixture(node, serial_of(node), portal_open);
        let rotated =
            tokio::time::timeout(START_TIMEOUT + Duration::from_secs(1), capture.next_frame())
                .await
                .unwrap();
        assert!(matches!(rotated, Err(error) if error.to_string().contains("upright")));
    }
}
