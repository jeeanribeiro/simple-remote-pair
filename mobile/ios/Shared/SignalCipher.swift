import CryptoKit
import Foundation
import Security

struct Invitation {
    let room: String
    let token: String
    let invite: String
    let key: Data

    init() throws {
        let token = try Self.random().base64URL
        self.token = token
        room = Data(SHA256.hash(data: Data(token.utf8))).base64URL
        invite = try Self.random().base64URL
        key = try Self.random()
    }

    func url(at origin: URL) throws -> URL {
        guard let url = URL(string: "\(origin.absoluteString)/#/invite/\(room)/\(invite)/\(key.base64URL)") else {
            throw SessionFailure(message: "The invitation could not be created.")
        }
        return url
    }

    private static func random() throws -> Data {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw SessionFailure(message: "The invitation could not be created securely.")
        }
        return Data(bytes)
    }
}

/// Host prefix 1, guest prefix 2, both big-endian with a 64-bit sequence.
/// Authenticate the room ID as associated data. Frames carry nonce, ciphertext and tag.
struct SignalCipher {
    private let key: SymmetricKey
    private let room: Data
    private var sent: UInt64 = 0
    private var received: UInt64 = 0

    init(key: Data, room: String) {
        self.key = SymmetricKey(data: key)
        self.room = Data(room.utf8)
    }

    mutating func seal(_ cleartext: Data) throws -> String {
        guard sent < UInt64.max else { throw invalid }
        let next = sent + 1
        let nonce = try AES.GCM.Nonce(data: Self.nonce(role: 1, sequence: next))
        let sealed = try AES.GCM.seal(cleartext, using: key, nonce: nonce, authenticating: room)
        guard let packet = sealed.combined else { throw invalid }
        let box = packet.base64URL
        guard box.utf8.count <= 96 * 1024 else { throw invalid }
        sent = next
        return box
    }

    mutating func open(_ box: String) throws -> Data {
        guard received < UInt64.max, (38...96 * 1024).contains(box.utf8.count),
              let packet = Data(base64URL: box), packet.count >= 28,
              Data(packet.prefix(12)) == Self.nonce(role: 2, sequence: received + 1) else {
            throw invalid
        }
        let sealed = try AES.GCM.SealedBox(combined: packet)
        let clear = try AES.GCM.open(sealed, using: key, authenticating: room)
        received += 1
        return clear
    }

    private var invalid: SessionFailure { SessionFailure(message: "Encrypted signaling could not be verified.") }

    private static func nonce(role: UInt32, sequence: UInt64) -> Data {
        var role = role.bigEndian
        var sequence = sequence.bigEndian
        var nonce = withUnsafeBytes(of: &role) { Data($0) }
        nonce.append(withUnsafeBytes(of: &sequence) { Data($0) })
        return nonce
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
    }

    init?(base64URL value: String) {
        guard value.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil else {
            return nil
        }
        let padding = String(repeating: "=", count: (4 - value.utf8.count % 4) % 4)
        self.init(base64Encoded: value.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/") + padding)
    }
}
