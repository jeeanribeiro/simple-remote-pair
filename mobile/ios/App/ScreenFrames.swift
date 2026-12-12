import CoreMedia
import CoreVideo
import Foundation
import WebRTC

/// Hand off from the capture queue to WebRTC without retaining a queue of video frames.
final class ScreenFrames: @unchecked Sendable {
    private let lock = NSLock()
    private var streamID: ObjectIdentifier?
    private var capturer: RTCVideoCapturer?
    private var source: RTCVideoSource?
    private var lastTimestamp: Int64 = .min
    private var format: (width: Int32, height: Int32)?

    func beginCapture(of stream: AnyObject) {
        lock.lock()
        defer { lock.unlock() }
        streamID = ObjectIdentifier(stream)
    }

    func endCapture() {
        lock.lock()
        defer { lock.unlock() }
        streamID = nil
        capturer = nil
        source = nil
    }

    func enable(source: RTCVideoSource, capturer: RTCVideoCapturer) {
        lock.lock()
        defer { lock.unlock() }
        self.source = source
        self.capturer = capturer
        lastTimestamp = .min
        format = nil
    }

    func disable() {
        lock.lock()
        defer { lock.unlock() }
        source = nil
        capturer = nil
    }

    func ingest(_ sample: CMSampleBuffer, from stream: AnyObject) {
        lock.lock()
        defer { lock.unlock() }
        guard streamID == ObjectIdentifier(stream), let source, let capturer,
              CMSampleBufferDataIsReady(sample),
              let pixels = CMSampleBufferGetImageBuffer(sample) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        guard pts.isNumeric else { return }
        let timestamp = CMTimeConvertScale(pts, timescale: 1_000_000_000, method: .default).value
        if lastTimestamp != .min && (timestamp <= lastTimestamp || timestamp - lastTimestamp < 66_000_000) {
            return
        }
        lastTimestamp = timestamp
        let width = Double(CVPixelBufferGetWidth(pixels))
        let height = Double(CVPixelBufferGetHeight(pixels))
        guard width > 0, height > 0 else { return }
        let ratio = min(1, min(1_280 / max(width, height), 720 / min(width, height)))
        let outputWidth = Int32(width * ratio) / 2 * 2
        let outputHeight = Int32(height * ratio) / 2 * 2
        guard outputWidth > 0 && outputHeight > 0 else { return }
        if format?.width != outputWidth || format?.height != outputHeight {
            source.adaptOutputFormat(toWidth: outputWidth, height: outputHeight, fps: 15)
            format = (outputWidth, outputHeight)
        }
        let buffer = RTCCVPixelBuffer(pixelBuffer: pixels)
        let frame = RTCVideoFrame(buffer: buffer, rotation: ._0, timeStampNs: timestamp)
        source.capturer(capturer, didCapture: frame)
    }
}
