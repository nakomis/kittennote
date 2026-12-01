import KittenNoteShared
import SwiftUI

/// Account, sync and environment. The macOS Settings scene; pushed from the sidebar on iOS.
struct SettingsView: View {
    @Environment(AppModel.self) private var model
    @State private var confirmSignOut = false

    var body: some View {
        Form {
            Section("Account") {
                LabeledContent("Signed in as", value: model.email ?? "—")
                Button("Sign Out…", role: .destructive) { confirmSignOut = true }
                    .disabled(!model.isSignedIn)
            }
            Section("Sync") {
                LabeledContent("Status") { SyncStatusView() }
                LabeledContent("Waiting to sync", value: "\(model.status.pendingCount)")
                LabeledContent("Last synced", value: model.status.lastSyncedAt?.formatted(date: .abbreviated, time: .shortened) ?? "Never")
                Button("Sync Now") { Task { await model.syncNow() } }
                    .disabled(!model.isSignedIn)
            }
            Section("Environment") {
                LabeledContent("Environment", value: model.environment.isSandbox ? "Sandbox" : "Production")
                LabeledContent("API", value: model.environment.apiURL.host() ?? "")
                LabeledContent("Sign-in", value: model.environment.cognitoDomain)
                LabeledContent("Version", value: Self.version)
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Settings")
        .confirmationDialog("Sign out?", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive) { Task { await model.signOut() } }
        } message: {
            Text(model.status.pendingCount > 0
                 ? "\(model.status.pendingCount) changes haven't synced yet and will be lost."
                 : "Your notes stay on the server; this device's copy is removed.")
        }
    }

    static var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }
}
