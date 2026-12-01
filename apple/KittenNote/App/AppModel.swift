import AuthenticationServices
import Foundation
import KittenNoteShared
import Observation
import SwiftUI

/// What the sidebar can select.
enum SidebarItem: Hashable, Sendable {
    case allNotes
    case notebook(String)
    case sharedWithMe
    case tag(String)
    case trash

    var filter: NoteFilter {
        switch self {
        case .allNotes: .all
        case .notebook(let id): .notebook(id)
        case .sharedWithMe: .sharedWithMe
        case .tag(let t): .tag(t)
        case .trash: .trash
        }
    }
}

/// App-wide state: environment, auth, the local store and the sync engine. Views read the store
/// directly (it's cheap and synchronous) and reload when `dataVersion` changes.
@MainActor
@Observable
final class AppModel {
    let environment: AppEnvironment
    let auth: AuthSession
    let store: LocalStore
    let cache: AttachmentCache
    let api: APIClient
    let engine: SyncEngine
    let attachments: AttachmentService

    private(set) var isSignedIn = false
    private(set) var isRestoring = true
    private(set) var email: String?
    private(set) var userId: String?
    private(set) var status = SyncStatus()
    /// Bumped whenever the store changes (locally, by sync, or by the share extension).
    private(set) var dataVersion = 0
    var signInError: String?
    var isSigningIn = false
    var lastError: String?

    // Navigation and menu-command requests.
    var selection: SidebarItem? = .allNotes
    var selectedNoteId: String?
    var newNoteRequest = 0
    var newNotebookRequest = 0
    var searchFocusRequest = 0

    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    @ObservationIgnored private var darwinObserver: DarwinObserver?

    init() {
        let env = AppEnvironment.fromBundle()
        environment = env
        let tokenStore = KeychainTokenStore(account: "cognito-\(env.name)", accessGroup: env.keychainGroup)
        let auth = AuthSession(config: env.authConfig, store: tokenStore)
        self.auth = auth
        // The app doesn't post Darwin notifications (it would only wake itself); the extension does.
        let store: LocalStore
        do {
            store = try LocalStore(url: SharedContainer.storeURL(environment: env.name), postsDarwinNotifications: false)
        } catch {
            // A corrupt or unreadable store shouldn't brick the app: run from memory and say so.
            store = try! LocalStore(url: nil)
            lastError = "Couldn't open the local store (\(error.localizedDescription)). Working from memory."
        }
        self.store = store
        cache = AttachmentCache()
        api = APIClient(baseURL: env.apiURL) { try await auth.idToken() }
        engine = SyncEngine(store: store, api: api, cache: cache)
        attachments = AttachmentService(cache: cache, store: store, api: api)

        observers.append(
            NotificationCenter.default.addObserver(forName: LocalStore.didChange, object: store, queue: .main) {
                [weak self] _ in MainActor.assumeIsolated { self?.dataVersion += 1 }
            })
        // The share extension wrote to the store: reload and push its outbox.
        darwinObserver = DarwinObserver(name: LocalStore.darwinChangeName) { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.dataVersion += 1
                await self.engine.localChange()
            }
        }
        let engine = engine
        Task { [weak self] in
            for await status in engine.statusUpdates {
                self?.status = status
            }
        }
    }

    // MARK: - Session

    func restore() async {
        defer { isRestoring = false }
        guard let tokens = await auth.currentTokens() else { return }
        adopt(tokens)
        await engine.start()
        await engine.sync(.launch)
    }

    private func adopt(_ tokens: TokenSet) {
        isSignedIn = true
        email = tokens.email
        userId = tokens.sub
    }

    var isConfigured: Bool { !environment.cognitoClientId.isEmpty && !environment.cognitoClientId.hasPrefix("REPLACE") }

    func signIn(using session: WebAuthenticationSession) async {
        guard isConfigured else {
            signInError = AuthError.notConfigured.localizedDescription
            return
        }
        signInError = nil
        isSigningIn = true
        defer { isSigningIn = false }
        let pkce = PKCE()
        do {
            let url = await auth.authorizeURL(pkce: pkce)
            let callback = try await session.authenticate(
                using: url, callbackURLScheme: environment.authConfig.callbackScheme,
                preferredBrowserSession: .ephemeral)
            let tokens = try await auth.completeSignIn(callback: callback, pkce: pkce)
            // A different user than last time: start from a clean store.
            if let previous = store.syncValue("userId"), previous != tokens.sub { try? store.reset() }
            try? store.setSyncValue("userId", tokens.sub)
            adopt(tokens)
            await engine.start()
            await engine.sync(.manual)
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            // The user closed the sheet.
        } catch {
            signInError = error.localizedDescription
        }
    }

    func signOut() async {
        await engine.stop()
        await auth.signOut()
        try? store.reset()
        isSignedIn = false
        email = nil
        userId = nil
        selection = .allNotes
        selectedNoteId = nil
    }

    func setActive(_ active: Bool) async {
        guard isSignedIn else { return }
        await engine.setActive(active)
    }

    func syncNow() async { await engine.sync(.manual) }

    // MARK: - Edits (all local-first; the engine pushes them)

    private func perform(_ body: () throws -> Void) {
        do {
            try body()
            Task { await engine.localChange() }
        } catch {
            lastError = error.localizedDescription
        }
    }

    /// The notebook a new note goes into: the selected one if writable, else the first owned one;
    /// creates "Notes" if there are none.
    func defaultNotebookId() -> String? {
        let notebooks = store.notebooks()
        if case .notebook(let id) = selection, let nb = notebooks.first(where: { $0.id == id }), nb.role.canWrite {
            return id
        }
        if let owned = notebooks.first(where: { $0.role == .owner }) { return owned.id }
        if let writable = notebooks.first(where: { $0.role.canWrite }) { return writable.id }
        return (try? store.createNotebook(name: "Notes", ownerId: userId ?? ""))?.id
    }

    @discardableResult
    func newNote(in notebookId: String? = nil, tags: [String] = []) -> String? {
        guard let nb = notebookId ?? defaultNotebookId() else { return nil }
        var id: String?
        perform { id = try store.createNote(notebookId: nb, title: "", tags: tags).id }
        if let id {
            if case .trash = selection { selection = .allNotes }
            selectedNoteId = id
        }
        return id
    }

    func newNotebook(named name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        var created: LocalNotebook?
        perform { created = try store.createNotebook(name: trimmed, ownerId: userId ?? "") }
        if let created { selection = .notebook(created.id) }
    }

    func renameNotebook(_ id: String, to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        perform { try store.renameNotebook(id: id, name: trimmed) }
    }

    func deleteNotebook(_ id: String) {
        perform { try store.deleteNotebook(id: id) }
        if selection == .notebook(id) { selection = .allNotes }
    }

    func saveTitle(_ noteId: String, _ title: String) { perform { try store.updateNote(id: noteId, title: title) } }

    func saveDoc(_ noteId: String, _ doc: Doc, plainText: String) {
        perform { try store.updateNote(id: noteId, doc: doc, plainText: plainText) }
    }

    func saveTags(_ noteId: String, _ tags: [String]) { perform { try store.updateNote(id: noteId, tags: tags) } }

    func trash(_ noteId: String) {
        perform { try store.trashNote(id: noteId) }
        if selectedNoteId == noteId { selectedNoteId = nil }
    }

    func restore(_ noteId: String) { perform { try store.restoreNote(id: noteId) } }

    func purge(_ noteId: String) {
        perform { try store.purgeNote(id: noteId) }
        if selectedNoteId == noteId { selectedNoteId = nil }
    }

    func move(_ noteId: String, to notebookId: String) { perform { try store.moveNote(id: noteId, to: notebookId) } }

    /// Copies picked files into the attachment cache and queues their upload. Returns their metadata
    /// for the editor to insert (in that order, after the upload ops — see `LocalStore.addAttachment`).
    func attach(_ urls: [URL], to noteId: String) -> [Attachment] {
        var added: [Attachment] = []
        for url in urls {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { continue }
            if data.count > 100 * 1024 * 1024 {
                lastError = "\(url.lastPathComponent) is over the 100 MB attachment limit."
                continue
            }
            do {
                let meta = try cache.ingest(data, filename: url.lastPathComponent)
                try store.addAttachment(meta, toNote: noteId)
                added.append(meta)
            } catch {
                lastError = error.localizedDescription
            }
        }
        if !added.isEmpty { Task { await engine.localChange() } }
        return added
    }

    func role(ofNotebook id: String) -> Role? { store.notebook(id: id)?.role }
}

/// Listens for a Darwin (cross-process) notification.
final class DarwinObserver: @unchecked Sendable {
    private let name: String
    private let handler: @Sendable () -> Void

    init(name: String, handler: @escaping @Sendable () -> Void) {
        self.name = name
        self.handler = handler
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                Unmanaged<DarwinObserver>.fromOpaque(observer).takeUnretainedValue().handler()
            }, name as CFString, nil, .deliverImmediately)
    }

    deinit {
        CFNotificationCenterRemoveObserver(
            CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque(),
            CFNotificationName(name as CFString), nil)
    }
}
