import Foundation

struct SessionFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct Relay {
    let urls: [String]
    let username: String
    let credential: String

    static func parse(_ input: String, username: String, password: String) throws -> Relay? {
        let urls = input.split {
            $0.isWhitespace || $0 == ","
        }.map(String.init)
        if urls.isEmpty && username.isEmpty && password.isEmpty { return nil }
        let pattern = #"^turns?:[^\s/?#@]+(?:\?transport=(?:udp|tcp))?$"#
        guard (1...4).contains(urls.count),
              urls.allSatisfy({ $0.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil }),
              !username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, username.utf16.count <= 512,
              !password.isEmpty, password.utf16.count <= 512 else {
            throw SessionFailure(message: "Enter valid TURN URLs, a username and a temporary password.")
        }
        return Relay(urls: urls, username: username, credential: password)
    }
}

struct SessionRequest {
    let origin: URL
    let relay: Relay?

    static func parseOrigin(_ input: String) throws -> URL {
        guard var components = URLComponents(string: input.trimmingCharacters(in: .whitespacesAndNewlines)),
              components.scheme?.lowercased() == "https",
              let host = components.host, !host.isEmpty,
              components.user == nil, components.password == nil,
              components.path.isEmpty || components.path == "/",
              components.query == nil, components.fragment == nil else {
            throw SessionFailure(message: "Enter your ScreenInvite HTTPS address.")
        }
        components.scheme = "https"
        components.host = host.lowercased()
        components.path = ""
        if components.port == 443 { components.port = nil }
        guard let url = components.url else {
            throw SessionFailure(message: "Enter your ScreenInvite HTTPS address.")
        }
        return url
    }
}

struct SessionStatus {
    enum Phase {
        case starting, waiting, approval, connecting, connected, ended
    }

    let phase: Phase
    let message: String
    let invite: URL?
    let guest: String?
}
