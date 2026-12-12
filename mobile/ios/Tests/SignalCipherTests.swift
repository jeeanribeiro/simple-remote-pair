import Foundation
import XCTest

final class SignalCipherTests: XCTestCase {
    private let room = "tk1AwuTufu--e3mpLsQZS0rGFa9ryJEw_uKy2xETw98"
    private let key = Data((0..<32).map(UInt8.init))
    private let payload = Data(#"{"kind":"retry","attempt":1}"#.utf8)
    private let guestPacket = "AAAAAgAAAAAAAAABxdpUhLw6FcCeFNC6xzuTggqZikURlAaCHpWSVQHHtWYJdmSHhZCl2EX2K0w"
    private let hostPacket = "AAAAAQAAAAAAAAAB0DWvp6C6weHIRXrJmboa61MsiHeKs2WHUWhnO1i6UIM-27LjB2NsndpiB7U"

    func testMatchesWebCryptoPacketsInBothDirections() throws {
        var cipher = SignalCipher(key: key, room: room)
        XCTAssertEqual(try cipher.open(guestPacket), payload)
        XCTAssertEqual(try cipher.seal(payload), hostPacket)
        XCTAssertThrowsError(try cipher.open(guestPacket))
    }

    func testValidatesRoleRoomAndCiphertextBeforeAcceptingPacket() throws {
        var cipher = SignalCipher(key: key, room: room)
        XCTAssertThrowsError(try cipher.open(hostPacket))
        let altered = guestPacket.replacingCharacters(in: guestPacket.index(
            guestPacket.startIndex, offsetBy: 20
        )...guestPacket.index(guestPacket.startIndex, offsetBy: 20), with: "A")
        XCTAssertThrowsError(try cipher.open(altered))
        XCTAssertEqual(try cipher.open(guestPacket), payload)

        var wrongRoom = SignalCipher(key: key, room: String(room.reversed()))
        XCTAssertThrowsError(try wrongRoom.open(guestPacket))
    }

    func testRequiresAnHTTPSOrigin() throws {
        XCTAssertEqual(try SessionRequest.parseOrigin(" https://EXAMPLE.com:443/ ").absoluteString,
                       "https://example.com")
        for url in ["http://example.com", "https://user@example.com", "https://example.com/path",
                    "https://example.com/?q=1", "https://example.com/#key"] {
            XCTAssertThrowsError(try SessionRequest.parseOrigin(url))
        }
    }

    func testRelayRequiresTemporaryCredentialsAndTurnURLs() throws {
        XCTAssertNil(try Relay.parse("", username: "", password: ""))
        XCTAssertEqual(try Relay.parse("turns:relay.example:443?transport=tcp",
                                      username: "temporary", password: "one-session")?.urls,
                       ["turns:relay.example:443?transport=tcp"])
        XCTAssertThrowsError(try Relay.parse("stun:relay.example:3478", username: "a", password: "b"))
        XCTAssertThrowsError(try Relay.parse("turn:relay.example:3478", username: "a", password: ""))
    }
}
