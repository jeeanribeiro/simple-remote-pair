import Foundation

/// Exchange encrypted WebRTC offers, answers and ICE candidates with the Worker.
@MainActor
final class SignalSocket {
    typealias Frame = [String: Any]
    private let session = URLSession(configuration: .ephemeral)
    private var socket: URLSessionWebSocketTask?
    private var incoming: Task<Void, Never>?
    private var outgoing: Task<Void, Never>?
    private var queue: AsyncStream<String>.Continuation?
    private var cipher: SignalCipher
    private let onMessage: (Frame) async throws -> Void
    private let onFailure: () -> Void

    init(origin: URL, invitation: Invitation,
         onMessage: @escaping (Frame) async throws -> Void, onFailure: @escaping () -> Void) throws {
        self.cipher = SignalCipher(key: invitation.key, room: invitation.room)
        self.onMessage = onMessage
        self.onFailure = onFailure
        var url = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        url?.scheme = "wss"
        url?.path = "/api/rooms/\(invitation.room)"
        guard let endpoint = url?.url else { throw SessionFailure(message: "Invalid session endpoint.") }
        var request = URLRequest(url: endpoint)
        request.setValue(origin.absoluteString, forHTTPHeaderField: "Origin")

        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 96 * 1024 + 256
        self.socket = socket
        let stream = AsyncStream(String.self, bufferingPolicy: .bufferingOldest(128)) {
            self.queue = $0
        }
        socket.resume()
        outgoing = Task { [weak self] in
            do {
                for await frame in stream {
                    if Task.isCancelled { return }
                    try await socket.send(.string(frame))
                }
            } catch {
                if !Task.isCancelled { self?.onFailure() }
            }
        }
        incoming = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let packet = try await socket.receive()
                    guard let self, !Task.isCancelled else { return }
                    guard case .string(let packet) = packet else {
                        throw SessionFailure(message: "Invalid signaling frame.")
                    }
                    let decoded = try self.decode(Data(packet.utf8))
                    try await self.onMessage(decoded)
                }
            } catch {
                if !Task.isCancelled { self?.onFailure() }
            }
        }
    }

    func send(_ frame: Frame) throws {
        let data = try JSONSerialization.data(withJSONObject: frame)
        guard let queue, let utf8 = String(data: data, encoding: .utf8) else {
            throw SessionFailure(message: "The signaling connection is closed.")
        }
        guard case .enqueued = queue.yield(utf8) else {
            throw SessionFailure(message: "The signaling connection stopped responding.")
        }
    }

    func signal(_ data: Frame) throws {
        let encoded = try JSONSerialization.data(withJSONObject: data)
        try send(["t": "signal", "data": ["box": cipher.seal(encoded)]])
    }

    func close(declining: Bool = false) {
        incoming?.cancel()
        outgoing?.cancel()
        queue?.finish()
        if declining, let socket {
            let session = self.session
            Task {
                try? await socket.send(.string(#"{"t":"reject"}"#))
                socket.cancel(with: .normalClosure, reason: nil)
                session.invalidateAndCancel()
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                session.invalidateAndCancel()
            }
        } else {
            socket?.cancel(with: .normalClosure, reason: nil)
            session.invalidateAndCancel()
        }
        incoming = nil
        outgoing = nil
        queue = nil
        socket = nil
    }

    private func decode(_ packet: Data) throws -> Frame {
        guard var frame = try JSONSerialization.jsonObject(with: packet) as? Frame else {
            throw SessionFailure(message: "Invalid signaling frame.")
        }
        if frame["t"] as? String == "signal" {
            guard let envelope = frame["data"] as? Frame,
                  let box = envelope["box"] as? String,
                  let decoded = try JSONSerialization.jsonObject(with: cipher.open(box)) as? Frame else {
                throw SessionFailure(message: "Invalid encrypted signaling frame.")
            }
            frame["data"] = decoded
        }
        return frame
    }
}
