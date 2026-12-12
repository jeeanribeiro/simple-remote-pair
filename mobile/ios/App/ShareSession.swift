import Foundation
import WebRTC

@MainActor
final class ShareSession: NSObject {
    private static let maxAttempts = 6
    private let request: SessionRequest
    private let frames: ScreenFrames
    private let invitation: Invitation
    private let onStatus: (SessionStatus) -> Void
    private let onEnd: (String) -> Void
    private lazy var factory = RTCPeerConnectionFactory(
        encoderFactory: RTCDefaultVideoEncoderFactory(),
        decoderFactory: RTCDefaultVideoDecoderFactory()
    )
    private var socket: SignalSocket?
    private var peer: RTCPeerConnection?
    private var video: RTCVideoSource?
    private var capturer: RTCVideoCapturer?
    private var heartbeat: Task<Void, Never>?
    private var timeout: Task<Void, Never>?
    private var phase: SessionStatus.Phase = .starting
    private var message = "Opening a private session…"
    private var statusInvite: URL?
    private var guest: String?
    private var accepted = false
    private var admitted = false
    private var ended = false
    private var attempt = 0
    private var relayAttempt = false
    private var hasConnected = false
    private var offerSent = false
    private var localCandidates: [RTCIceCandidate] = []
    private var remoteCandidates: [RTCIceCandidate] = []
    private var sessionLimit: Task<Void, Never>?

    init(request: SessionRequest, frames: ScreenFrames, onStatus: @escaping (SessionStatus) -> Void,
         onEnd: @escaping (String) -> Void) throws {
        self.request = request
        self.frames = frames
        self.invitation = try Invitation()
        self.onStatus = onStatus
        self.onEnd = onEnd
    }

    func start() throws {
        publish()
        socket = try SignalSocket(origin: request.origin, invitation: invitation,
                                  onMessage: { [weak self] in try await self?.receiveFrame($0) },
                                  onFailure: { [weak self] in self?.end("The session connection closed.") })
        try socket?.send(["t": "host", "token": invitation.token, "invite": invitation.invite])
        schedule(seconds: 8) { [weak self] in self?.end("The signaling service did not respond.") }
        heartbeat = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 40_000_000_000)
                guard let self, !Task.isCancelled else { break }
                do {
                    try self.socket?.send(["t": "ping"])
                } catch {
                    self.end("The session connection closed.")
                }
            }
        }
        sessionLimit = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 7_200_000_000_000)
            if !Task.isCancelled { self?.end("The two-hour session limit was reached.") }
        }
    }

    func stop(_ reason: String) {
        guard !ended else { return }
        ended = true
        heartbeat?.cancel()
        timeout?.cancel()
        sessionLimit?.cancel()
        frames.disable()
        peer?.close()
        peer = nil
        video = nil
        capturer = nil
        socket?.close()
        socket = nil
        localCandidates.removeAll()
        remoteCandidates.removeAll()
        statusInvite = nil
        guest = nil
        phase = .ended
        message = reason
        publish()
    }

    func end(_ reason: String) {
        guard !ended else { return }
        stop(reason)
        onEnd(reason)
    }

    private func publish() {
        onStatus(SessionStatus(phase: phase, message: message, invite: statusInvite, guest: guest))
    }

    private func update(_ phase: SessionStatus.Phase, _ message: String) {
        self.phase = phase
        self.message = message
        publish()
    }

    func accept() {
        guard !ended, phase == .approval, !accepted else { return }
        do {
            accepted = true
            try socket?.send(["t": "accept"])
            update(.connecting, "Waiting for the secure connection…")
        } catch {
            end("The signaling connection closed.")
        }
    }

    func reject() {
        guard !ended, phase == .approval, !accepted else { return }
        socket?.close(declining: true)
        socket = nil
        end("Invitation declined.")
    }

    private func receiveFrame(_ frame: SignalSocket.Frame) async throws {
        guard !ended else { return }
        switch frame["t"] as? String {
        case "ready":
            guard phase == .starting else { return }
            statusInvite = try invitation.url(at: request.origin)
            update(.waiting, "Waiting for a guest.")
            schedule(seconds: 5 * 60) { [weak self] in self?.end("The invitation expired.") }
        case "join-request":
            guard phase == .waiting else { return }
            statusInvite = nil
            guest = frame["name"] as? String ?? "Guest"
            update(.approval, "A guest requested access.")
            schedule(seconds: 60) { [weak self] in self?.end("The request to view expired.") }
        case "admitted":
            guard accepted, !admitted else { return }
            admitted = true
            try await offer(relay: nil)
        case "peer-left": end("The guest left the session.")
        case "error": end("The signaling service could not continue this session.")
        case "signal":
            guard admitted, let signal = frame["data"] as? SignalSocket.Frame else { return }
            try await receive(signal)
        default: break
        }
    }

    private func offer(relay: Relay?) async throws {
        guard accepted, admitted, !ended else { return }
        timeout?.cancel()
        frames.disable()
        peer?.close()
        offerSent = false
        localCandidates.removeAll()
        remoteCandidates.removeAll()
        attempt += 1
        let current = attempt
        relayAttempt = relay != nil
        hasConnected = false
        update(.connecting, relay == nil ? "Trying a direct connection…" : "Trying your configured relay…")

        let configuration = RTCConfiguration()
        configuration.sdpSemantics = .unifiedPlan
        configuration.iceTransportPolicy = relay == nil ? .all : .relay
        if let relay {
            configuration.iceServers = [
                RTCIceServer(urlStrings: relay.urls, username: relay.username, credential: relay.credential)
            ]
        } else {
            configuration.iceServers = [RTCIceServer(urlStrings: ["stun:stun.cloudflare.com:3478"])]
        }
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let peer = factory.peerConnection(with: configuration, constraints: constraints, delegate: self) else {
            throw SessionFailure(message: "WebRTC could not start.")
        }
        self.peer = peer
        let source = factory.videoSource(forScreenCast: true)
        let track = factory.videoTrack(with: source, trackId: "screeninvite-screen")
        let parameters = RTCRtpTransceiverInit()
        parameters.direction = .sendOnly
        parameters.streamIds = ["screeninvite"]
        guard peer.addTransceiver(with: track, init: parameters) != nil else {
            throw SessionFailure(message: "The video track could not start.")
        }
        video = source
        capturer = RTCVideoCapturer(delegate: source)

        let description: RTCSessionDescription = try await withCheckedThrowingContinuation { continuation in
            peer.offer(for: constraints) { description, error in
                if let description {
                    continuation.resume(returning: description)
                } else {
                    continuation.resume(throwing: error ?? SessionFailure(message: "Could not prepare the video."))
                }
            }
        }
        guard !ended, self.peer === peer else { return }
        try await setDescription(description, on: peer, remote: false)
        guard !ended, self.peer === peer else { return }
        var frame: SignalSocket.Frame = [
            "kind": "offer", "attempt": current,
            "description": ["type": "offer", "sdp": description.sdp]
        ]
        if let relay {
            frame["relay"] = ["urls": relay.urls, "username": relay.username, "credential": relay.credential]
        }
        try socket?.signal(frame)
        offerSent = true
        for candidate in localCandidates { try send(candidate) }
        localCandidates.removeAll()
        if peer.connectionState != .connected { scheduleRetry(current, seconds: 8) }
    }

    private func receive(_ signal: SignalSocket.Frame) async throws {
        guard signal["attempt"] as? Int == attempt, let peer else { return }
        switch signal["kind"] as? String {
        case "answer":
            guard peer.signalingState == .haveLocalOffer,
                  let description = signal["description"] as? SignalSocket.Frame,
                  description["type"] as? String == "answer", let sdp = description["sdp"] as? String else { return }
            try await setDescription(RTCSessionDescription(type: .answer, sdp: sdp), on: peer, remote: true)
            guard self.peer === peer else { return }
            for candidate in remoteCandidates { peer.add(candidate) { _ in } }
            remoteCandidates.removeAll()
        case "candidate":
            guard let value = signal["candidate"] as? SignalSocket.Frame, let sdp = value["candidate"] as? String,
                  let index = value["sdpMLineIndex"] as? Int, let media = Int32(exactly: index), media >= 0 else { return }
            let candidate = RTCIceCandidate(sdp: sdp, sdpMLineIndex: media, sdpMid: value["sdpMid"] as? String)
            if peer.remoteDescription != nil {
                peer.add(candidate) { _ in }
            } else if remoteCandidates.count < 64 {
                remoteCandidates.append(candidate)
            }
        case "retry": try await retry(attempt)
        default: break
        }
    }

    private func setDescription(_ description: RTCSessionDescription,
                                on peer: RTCPeerConnection, remote: Bool) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let complete: (Error?) -> Void = { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
            if remote { peer.setRemoteDescription(description, completionHandler: complete) }
            else { peer.setLocalDescription(description, completionHandler: complete) }
        }
    }

    private func send(_ candidate: RTCIceCandidate) throws {
        let payload: SignalSocket.Frame = [
            "candidate": candidate.sdp,
            "sdpMLineIndex": candidate.sdpMLineIndex,
            "sdpMid": (candidate.sdpMid as Any?) ?? NSNull() as Any
        ]
        try socket?.signal(["kind": "candidate", "attempt": attempt, "candidate": payload])
    }

    private func schedule(seconds: UInt64, _ work: @escaping () async -> Void) {
        timeout?.cancel()
        timeout = Task {
            try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            if !Task.isCancelled { await work() }
        }
    }

    private func scheduleRetry(_ attempt: Int, seconds: UInt64) {
        schedule(seconds: seconds) { [weak self] in
            do { try await self?.retry(attempt) }
            catch { self?.end("The video connection could not recover.") }
        }
    }

    private func retry(_ current: Int) async throws {
        guard !ended, current == attempt, peer?.connectionState != .connected else { return }
        if current < Self.maxAttempts, hasConnected {
            try await offer(relay: nil)
        } else if current < Self.maxAttempts, !relayAttempt, let relay = request.relay {
            try await offer(relay: relay)
        } else {
            end(relayAttempt
                ? "The configured relay was unavailable. Check its settings or use a private VPN."
                : "Direct connection was unavailable. Try the same network, a private VPN or your own TURN relay.")
        }
    }

    private func connectionChanged(_ peer: RTCPeerConnection, _ state: RTCPeerConnectionState) {
        guard !ended, self.peer === peer else { return }
        switch state {
        case .connected:
            guard accepted, admitted, let video, let capturer else { return }
            timeout?.cancel()
            hasConnected = true
            update(.connected, relayAttempt ? "Sharing through your relay." : "Sharing directly.")
            frames.enable(source: video, capturer: capturer)
        case .disconnected:
            frames.disable()
            update(.connecting, "Connection interrupted. Reconnecting…")
            scheduleRetry(attempt, seconds: 3)
        case .failed:
            frames.disable()
            scheduleRetry(attempt, seconds: 0)
        case .closed: frames.disable()
        default: break
        }
    }
}

extension ShareSession: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange state: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        dataChannel.close()
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        Task { @MainActor [weak self] in self?.connectionChanged(peerConnection, newState) }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        Task { @MainActor [weak self] in
            guard let self, !self.ended, self.peer === peerConnection else { return }
            do {
                if self.offerSent { try self.send(candidate) }
                else if self.localCandidates.count < 64 { self.localCandidates.append(candidate) }
            } catch { self.end("The signaling connection closed.") }
        }
    }
}
