import KittenNoteShared
import SwiftUI

/// Owner-only: who a notebook is shared with. Online only — sharing goes straight to the API.
struct NotebookSharesView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let notebook: LocalNotebook

    @State private var shares: [Share] = []
    @State private var loading = true
    @State private var error: String?
    @State private var email = ""
    @State private var role: ShareRole = .read
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Email address", text: $email)
                        .textContentType(.emailAddress)
                        #if os(iOS)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                        #endif
                        .autocorrectionDisabled()
                    Picker("Access", selection: $role) {
                        Text("Can view").tag(ShareRole.read)
                        Text("Can edit").tag(ShareRole.write)
                    }
                    Button("Share") { Task { await add() } }
                        .disabled(busy || !email.contains("@"))
                } header: {
                    Text("Invite")
                } footer: {
                    Text("They need a KittenNote account and must have signed in at least once.")
                }

                Section("Shared with") {
                    if loading {
                        ProgressView()
                    } else if shares.isEmpty {
                        Text("Only you").foregroundStyle(.secondary)
                    }
                    ForEach(shares) { share in
                        HStack {
                            Text(share.email)
                            Spacer()
                            Menu(share.role == .write ? "Can edit" : "Can view") {
                                Button("Can view") { Task { await change(share, to: .read) } }
                                Button("Can edit") { Task { await change(share, to: .write) } }
                                Divider()
                                Button("Remove", role: .destructive) { Task { await revoke(share) } }
                            }
                            .fixedSize()
                        }
                        .swipeActions {
                            Button("Remove", role: .destructive) { Task { await revoke(share) } }
                        }
                    }
                }

                if let error {
                    Section { Text(error).foregroundStyle(.red) }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Share “\(notebook.name)”")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await load() }
        }
        #if os(macOS)
            .frame(minWidth: 420, minHeight: 420)
        #endif
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do { shares = try await model.api.listShares(notebookId: notebook.id) } catch { self.error = message(error) }
    }

    private func add() async {
        busy = true
        defer { busy = false }
        do {
            let share = try await model.api.putShare(
                notebookId: notebook.id, email: email.trimmingCharacters(in: .whitespaces), role: role)
            shares.removeAll { $0.userId == share.userId }
            shares.append(share)
            email = ""
            error = nil
        } catch {
            self.error = message(error)
        }
    }

    private func change(_ share: Share, to role: ShareRole) async {
        do {
            let updated = try await model.api.putShare(notebookId: notebook.id, email: share.email, role: role)
            if let i = shares.firstIndex(where: { $0.userId == share.userId }) { shares[i] = updated }
        } catch {
            self.error = message(error)
        }
    }

    private func revoke(_ share: Share) async {
        do {
            try await model.api.deleteShare(notebookId: notebook.id, userId: share.userId)
            shares.removeAll { $0.userId == share.userId }
        } catch {
            self.error = message(error)
        }
    }

    private func message(_ error: Error) -> String {
        if case APIError.notFound(let code, _) = error, code == "unknown_user" {
            return "No KittenNote user has that email yet — ask them to sign in once first."
        }
        if case APIError.transport = error { return "You're offline. Sharing needs a connection." }
        return error.localizedDescription
    }
}
