import SwiftUI
import UIKit

@main
@MainActor
struct ScreenInviteApp: App {
    @StateObject private var host = ScreenCaptureHost()

    var body: some Scene {
        WindowGroup {
            ShareScreenView(host: host)
        }
    }
}

@MainActor
struct ShareScreenView: View {
    @ObservedObject var host: ScreenCaptureHost
    @AppStorage("signalingOrigin") private var origin = ""
    @State private var relayURLs = ""
    @State private var relayUsername = ""
    @State private var relayPassword = ""

    var body: some View {
        NavigationStack {
            Form {
                if !host.active {
                    Section("ScreenInvite service") {
                        TextField("https://screeninvite.example", text: $origin)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        DisclosureGroup("Optional TURN relay") {
                            TextField("TURN URLs", text: $relayURLs)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            TextField("Temporary username", text: $relayUsername)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            SecureField("Temporary password", text: $relayPassword)
                        }
                        Button("Share screen", action: share)
                    }
                }
                if let status = host.status {
                    Section("Session") {
                        Text(status.message)
                        if let invite = status.invite, status.phase == .waiting {
                            ShareLink(item: invite) {
                                Label("Share one-time invitation", systemImage: "square.and.arrow.up")
                            }
                        }
                        if status.phase == .approval {
                            let name = status.guest ?? "Guest"
                            Text("\(name) wants to view your screen.")
                            Button("Allow viewing", action: host.accept)
                            Button("Decline", role: .destructive, action: host.reject)
                        }
                    }
                }
                if host.active {
                    Section {
                        Button("Stop sharing", role: .destructive) { host.stop() }
                    }
                }
            }
            .navigationTitle("ScreenInvite")
            .onReceive(NotificationCenter.default.publisher(
                for: UIApplication.protectedDataWillBecomeUnavailableNotification
            )) { _ in
                if host.active { host.stop("Device locked. Sharing ended.") }
            }
        }
    }

    private func share() {
        do {
            let request = SessionRequest(
                origin: try SessionRequest.parseOrigin(origin),
                relay: try Relay.parse(relayURLs, username: relayUsername, password: relayPassword)
            )
            host.chooseScreen(request)
            relayPassword = ""
        } catch {
            host.showError(error.localizedDescription)
        }
    }
}
