import CoreMedia
import Foundation
import ScreenCaptureKit
import SwiftUI
import WebRTC

@MainActor
final class ScreenCaptureHost: NSObject, ObservableObject {
    private static let webRTCReady = RTCInitializeSSL()

    @Published private(set) var status: SessionStatus?
    @Published private(set) var active = false

    private let picker = SCContentSharingPicker.shared
    private let frames = ScreenFrames()
    private let captureQueue = DispatchQueue(label: "ScreenInvite.ScreenCapture")
    private var pending: SessionRequest?
    private var pickerActive = false
    private var stream: SCStream?
    private var session: ShareSession?

    func chooseScreen(_ request: SessionRequest) {
        guard !active else { return }
        guard picker.isAvailable else {
            showError("Screen sharing is unavailable on this device.")
            return
        }
        active = true
        pending = request
        status = SessionStatus(phase: .starting, message: "Choose what to share in the iOS picker.",
                               invite: nil, guest: nil)
        var config = SCContentSharingPickerConfiguration()
        config.showsMicrophoneControl = false
        config.showsCameraControl = false
        picker.defaultConfiguration = config
        picker.add(self)
        pickerActive = true
        picker.isActive = true
        picker.present()
    }

    func accept() { session?.accept() }
    func reject() { session?.reject() }

    func showError(_ message: String) {
        status = SessionStatus(phase: .ended, message: message, invite: nil, guest: nil)
    }

    func stop(_ message: String = "Sharing stopped.") {
        guard active else { return }
        frames.endCapture()
        active = false
        pending = nil
        session?.stop(message)
        session = nil
        if pickerActive {
            picker.remove(self)
            picker.isActive = false
            pickerActive = false
        }
        if let old = stream {
            stream = nil
            Task { try? await old.stopCapture() }
        }
        showError(message)
    }

    private func selected(_ filter: SCContentFilter, for current: SCStream?) async {
        if let current, current === stream {
            stop("The screen selection changed. Start a new share.")
            return
        }
        guard active, stream == nil, let request = pending else { return }
        pending = nil

        let configuration = SCStreamConfiguration()
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 15)
        configuration.queueDepth = 3
        configuration.capturesAudio = false
        let stream = SCStream(filter: filter, configuration: configuration, delegate: self)
        self.stream = stream
        do {
            try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
            frames.beginCapture(of: stream)
            try await stream.startCapture()
            guard active, self.stream === stream else {
                try? await stream.stopCapture()
                return
            }
            guard Self.webRTCReady else {
                throw SessionFailure(message: "Secure video could not start.")
            }
            let session = try ShareSession(request: request, frames: frames,
                                           onStatus: { [weak self] in self?.status = $0 },
                                           onEnd: { [weak self] in self?.stop($0) })
            self.session = session
            try session.start()
        } catch {
            if self.stream === stream {
                stop((error as? SessionFailure)?.message ?? "The system could not start screen sharing.")
            }
        }
    }
}

extension ScreenCaptureHost: SCContentSharingPickerObserver, SCStreamOutput, SCStreamDelegate {
    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor [weak self] in
            if self?.pending != nil { self?.stop("Sharing cancelled.") }
        }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker,
                                          didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor [weak self] in await self?.selected(filter, for: stream) }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor [weak self] in self?.stop("The screen sharing picker could not open.") }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { @MainActor [weak self] in
            if self?.stream === stream { self?.stop("The system ended screen sharing.") }
        }
    }

    nonisolated func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
                            of type: SCStreamOutputType) {
        if type == .screen { frames.ingest(sample, from: stream) }
    }
}
