//! Native prerequisites for attended Wayland control.
//!
//! The application can only enable input once the media sent to its guest is
//! produced by the same portal session that granted input. A browser's
//! independent screen picker does not supply that connection.

#[cfg(all(target_os = "linux", feature = "native-capture"))]
mod capture;
#[cfg(all(target_os = "linux", feature = "native-capture"))]
mod input;
#[cfg(target_os = "linux")]
pub mod portal;

#[cfg(all(target_os = "linux", feature = "native-capture"))]
pub use capture::{CaptureError, CaptureFrames, NativeFrame};
#[cfg(all(target_os = "linux", feature = "native-capture"))]
pub use input::{ControlGrant, Input, InputError, PointerButton};

/// ScreenCast's compositor geometry for a single selected monitor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorGeometry {
    serial: u64,
    logical_size: (u32, u32),
}

/// Geometry observed directly by the native PipeWire consumer.
/// This must be built from stream metadata, never browser or guest messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureFrame {
    pub serial: u64,
    pub pixel_size: (u32, u32),
    /// The visible area covers the full negotiated buffer and the capture has
    /// identity transform. Both conditions must be verified by the consumer.
    pub full_upright_frame: bool,
}

/// Coordinate space bound to an exact PipeWire source and a fixed frame mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PointerSpace {
    geometry: MonitorGeometry,
    initial_frame: CaptureFrame,
}

impl MonitorGeometry {
    pub fn new(serial: u64, width: i32, height: i32) -> Option<Self> {
        if serial == 0 || width <= 0 || height <= 0 {
            return None;
        }
        Some(Self {
            serial,
            logical_size: (width as u32, height as u32),
        })
    }

    pub fn serial(self) -> u64 {
        self.serial
    }

    pub fn bind(self, frame: CaptureFrame) -> Option<PointerSpace> {
        let (pixel_width, pixel_height) = frame.pixel_size;
        if frame.serial != self.serial
            || !frame.full_upright_frame
            || pixel_width == 0
            || pixel_height == 0
        {
            return None;
        }

        // The same monitor can have different pixel and compositor sizes.
        // Allow one pixel of rounding from fractional compositor scaling.
        let (logical_width, logical_height) = self.logical_size;
        let cross_width = u64::from(pixel_width) * u64::from(logical_height);
        let cross_height = u64::from(pixel_height) * u64::from(logical_width);
        if cross_width.abs_diff(cross_height) > u64::from(logical_width.max(logical_height)) {
            return None;
        }

        Some(PointerSpace {
            geometry: self,
            initial_frame: frame,
        })
    }
}

impl PointerSpace {
    /// A geometry or identity change requires revoking the local grant and
    /// obtaining another confirmed capture before subsequent input.
    pub fn matches(self, frame: CaptureFrame) -> bool {
        frame == self.initial_frame
    }

    pub fn position(self, frame: CaptureFrame, x: f64, y: f64) -> Option<(f64, f64)> {
        if !self.matches(frame) || !(0.0..=1.0).contains(&x) || !(0.0..=1.0).contains(&y) {
            return None;
        }
        let (width, height) = self.geometry.logical_size;
        Some((x * f64::from(width - 1), y * f64::from(height - 1)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FRAME: CaptureFrame = CaptureFrame {
        serial: 42,
        pixel_size: (2560, 1440),
        full_upright_frame: true,
    };

    #[test]
    fn absolute_input_uses_logical_coordinates_inside_the_monitor() {
        let space = MonitorGeometry::new(42, 1280, 720)
            .unwrap()
            .bind(FRAME)
            .unwrap();
        assert_eq!(space.position(FRAME, 0.0, 0.0), Some((0.0, 0.0)));
        assert_eq!(space.position(FRAME, 1.0, 1.0), Some((1279.0, 719.0)));
        assert_eq!(space.position(FRAME, 0.5, 0.5), Some((639.5, 359.5)));
        assert_eq!(space.position(FRAME, f64::NAN, 0.5), None);
        assert_eq!(space.position(FRAME, 0.5, f64::INFINITY), None);
        assert_eq!(space.position(FRAME, 1.01, 0.0), None);
    }

    #[test]
    fn requires_the_portal_source_and_verified_full_upright_frame() {
        let geometry = MonitorGeometry::new(42, 1280, 720).unwrap();
        assert_eq!(MonitorGeometry::new(0, 1280, 720), None);
        assert_eq!(MonitorGeometry::new(42, 0, 720), None);
        assert_eq!(
            geometry.bind(CaptureFrame {
                serial: 43,
                ..FRAME
            }),
            None
        );
        assert_eq!(
            geometry.bind(CaptureFrame {
                full_upright_frame: false,
                ..FRAME
            }),
            None
        );
        assert_eq!(
            geometry.bind(CaptureFrame {
                pixel_size: (1440, 2560),
                ..FRAME
            }),
            None
        );
        assert_eq!(
            geometry.bind(CaptureFrame {
                pixel_size: (0, 1440),
                ..FRAME
            }),
            None
        );
    }

    #[test]
    fn fractional_rounding_is_allowed_but_a_mode_change_requires_a_new_grant() {
        let mode = CaptureFrame {
            pixel_size: (2560, 1441),
            ..FRAME
        };
        let geometry = MonitorGeometry::new(42, 1280, 720).unwrap();
        let space = geometry.bind(mode).unwrap();
        assert!(space.matches(mode));
        assert!(!space.matches(FRAME));
        assert_eq!(space.position(FRAME, 0.5, 0.5), None);
        assert!(!space.matches(CaptureFrame { serial: 43, ..mode }));
        assert_eq!(
            geometry.bind(CaptureFrame {
                pixel_size: (2560, 1442),
                ..FRAME
            }),
            None
        );
    }
}
#[cfg(all(target_os = "linux", feature = "localhost-bridge"))]
pub mod bridge;
