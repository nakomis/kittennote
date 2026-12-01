import Foundation
import Network

public struct SyncStatus: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case idle
        case syncing
        case offline
        case signedOut
        case error(String)
    }

    public var phase: Phase
    public var pendingCount: Int
    public var lastSyncedAt: Date?

    public init(phase: Phase = .idle, pendingCount: Int = 0, lastSyncedAt: Date? = nil) {
        self.phase = phase
        self.pendingCount = pendingCount
        self.lastSyncedAt = lastSyncedAt
    }
}

public enum SyncTrigger: Sendable, Equatable {
    case launch, foreground, timer, localChange, network, manual

    /// Triggers that ignore the backoff window (the user asked, or the network just came back).
    var bypassesBackoff: Bool { self == .manual || self == .network || self == .launch || self == .foreground }
}

/// Two-way sync between the local store and the API.
///
/// **Push** sends the outbox strictly in order. Creates carry client ULIDs (idempotent on retry);
/// updates carry the `baseVersion` the local copy was edited from, so an edit made against a stale
/// version comes back as a server-side conflict copy, which is adopted as a new note.
///
/// **Pull** loops `GET /sync` with the stored cursor until `hasMore` is false, applying each page
/// and its cursor atomically: notebooks not returned are dropped (deleted or share revoked),
/// tombstones delete, and locally dirty notes are left for the push to reconcile.
///
/// Each `sync` pushes then pulls. Callers just poke it — on launch, on foreground, every 60s while
/// active, after local edits (debounced), and when the network comes back. Overlapping requests
/// coalesce into one follow-up run, and failures back off exponentially (5s doubling to 5 min).
public actor SyncEngine {
    public let store: LocalStore
    public let api: APIClient
    public let cache: AttachmentCache

    public nonisolated let statusUpdates: AsyncStream<SyncStatus>
    private let statusContinuation: AsyncStream<SyncStatus>.Continuation
    public private(set) var status: SyncStatus

    private var running = false
    private var rerun = false
    private var failures = 0
    private var nextAttempt: Date?
    private var isOnline = true
    private var isActive = false
    private var timerTask: Task<Void, Never>?
    private var debounceTask: Task<Void, Never>?
    private var pathMonitor: NWPathMonitor?

    public var debounceInterval: Duration = .seconds(2)
    public var timerInterval: Duration = .seconds(60)
    /// Guard against a server that never stops saying `hasMore`.
    var maxPullPages = 1_000

    public init(store: LocalStore, api: APIClient, cache: AttachmentCache) {
        self.store = store
        self.api = api
        self.cache = cache
        (statusUpdates, statusContinuation) = AsyncStream.makeStream(bufferingPolicy: .bufferingNewest(1))
        status = SyncStatus(pendingCount: store.pendingCount, lastSyncedAt: store.lastSyncedAt)
    }

    // MARK: - Scheduling

    /// Starts the 60-second timer and network monitoring. Call once from the app.
    public func start() {
        guard timerTask == nil else { return }
        isActive = true
        let interval = timerInterval
        timerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: interval)
                guard let self else { return }
                if await self.isActive { await self.sync(.timer) }
            }
        }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let online = path.status == .satisfied
            Task { await self?.networkChanged(online: online) }
        }
        monitor.start(queue: DispatchQueue(label: "com.nakomis.kittennote.path"))
        pathMonitor = monitor
    }

    public func stop() {
        timerTask?.cancel()
        timerTask = nil
        debounceTask?.cancel()
        pathMonitor?.cancel()
        pathMonitor = nil
    }

    /// The app moved to/from the foreground. Only syncs on the timer while active.
    public func setActive(_ active: Bool) async {
        isActive = active
        if active { await sync(.foreground) }
    }

    /// A local edit happened: sync shortly, coalescing a burst of keystrokes into one push.
    public func localChange() {
        publish()
        debounceTask?.cancel()
        let delay = debounceInterval
        debounceTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await self?.sync(.localChange)
        }
    }

    func networkChanged(online: Bool) async {
        let cameBack = online && !isOnline
        isOnline = online
        if cameBack {
            failures = 0
            nextAttempt = nil
            await sync(.network)
        } else if !online {
            status.phase = .offline
            publish()
        }
    }

    static func backoff(failures: Int) -> TimeInterval {
        min(300, 5 * pow(2, Double(max(0, failures - 1))))
    }

    // MARK: - Running

    /// Runs a sync unless one is already going (then one more run follows it). Never throws: the
    /// outcome lands in `status`.
    public func sync(_ trigger: SyncTrigger = .manual) async {
        if !trigger.bypassesBackoff, let next = nextAttempt, Date() < next { return }
        if !isOnline, trigger != .manual {
            status.phase = .offline
            publish()
            return
        }
        if running {
            rerun = true
            return
        }
        running = true
        defer { running = false }
        repeat {
            rerun = false
            status.phase = .syncing
            publish()
            do {
                try await syncOnce()
                failures = 0
                nextAttempt = nil
                status.phase = .idle
                status.lastSyncedAt = Date()
            } catch {
                failures += 1
                nextAttempt = Date().addingTimeInterval(Self.backoff(failures: failures))
                status.phase = Self.phase(for: error)
            }
            publish()
        } while rerun
    }

    static func phase(for error: Error) -> SyncStatus.Phase {
        switch error {
        case AuthError.signedOut, AuthError.sessionExpired, APIError.unauthorised: .signedOut
        case APIError.transport: .offline
        default: .error(error.localizedDescription)
        }
    }

    /// Push then pull, throwing on the first transient failure. Exposed for tests.
    public func syncOnce() async throws {
        try await push()
        try await pull()
    }

    private func publish() {
        status.pendingCount = store.pendingCount
        statusContinuation.yield(status)
    }

    // MARK: - Pull

    public func pull() async throws {
        var cursor = store.cursor
        for _ in 0..<maxPullPages {
            let page = try await api.sync(cursor: cursor)
            try store.applySyncPage(page)
            cursor = page.cursor
            if !page.hasMore { break }
        }
    }

    // MARK: - Push

    /// Pushes the outbox in order. Stops (throwing) at the first transient failure so ordering holds;
    /// permanent failures are resolved per op and the push carries on.
    public func push() async throws {
        while let op = store.pendingOps().first {
            try store.markInFlight(op.id)
            do {
                try await perform(op)
            } catch let error as APIError where !error.isTransient {
                try await resolvePermanentFailure(op, error)
            } catch {
                try? store.failOp(op, error: error.localizedDescription)
                throw error
            }
        }
    }

    private func perform(_ op: PendingOp) async throws {
        switch op.kind {
        case .createNotebook:
            let nb = try await api.createNotebook(name: op.payload.name ?? "Untitled")
            try store.remapNotebookId(from: op.entityId, to: nb)
            try store.completeOp(op)

        case .renameNotebook:
            let nb = try await api.renameNotebook(id: op.entityId, name: op.payload.name ?? "")
            try store.applyServerNotebook(nb)
            try store.completeOp(op)

        case .deleteNotebook:
            try await api.deleteNotebook(id: op.entityId)
            try store.removeNotebook(id: op.entityId)
            try store.completeOp(op)

        case .createNote:
            guard var local = store.anyNote(id: op.entityId) else { return try store.completeOp(op) }
            if try await pushNotebookFirst(local.notebookId) {
                local = store.anyNote(id: op.entityId) ?? local
            }
            // Never send a reference to an attachment the server hasn't confirmed yet; those nodes
            // follow in the update queued behind the uploads.
            let unconfirmed = store.pendingUploads(noteId: local.id)
            let doc = unconfirmed.isEmpty
                ? local.doc
                : DocModel.removingAttachments(from: local.doc, notIn: Set(local.attachments.keys).subtracting(unconfirmed))
            let note = try await api.createNote(
                notebookId: local.notebookId,
                CreateNoteRequest(
                    id: local.id, title: local.title, doc: doc, tags: local.tags, sourceUrl: local.sourceUrl,
                    createdAt: local.createdAt, updatedAt: local.updatedAt))
            try store.adoptPushed(note, completing: op)

        case .updateNote:
            guard let local = store.anyNote(id: op.entityId) else { return try store.completeOp(op) }
            let res = try await api.updateNote(
                id: local.id,
                UpdateNoteRequest(
                    baseVersion: local.version, title: local.title, doc: local.doc, tags: local.tags,
                    sourceUrl: .some(local.sourceUrl)))
            if let copy = res.conflictCopy {
                try store.adoptConflict(original: res.note, copy: copy, completing: op)
            } else {
                try store.adoptPushed(res.note, completing: op)
            }

        case .trashNote:
            try store.adoptPushed(try await api.trashNote(id: op.entityId), completing: op)

        case .restoreNote:
            try store.adoptPushed(try await api.restoreNote(id: op.entityId), completing: op)

        case .moveNote:
            guard op.payload.notebookId != nil else { return try store.completeOp(op) }
            _ = try await pushNotebookFirst(op.payload.notebookId!)
            // Re-read: pushing the notebook may have remapped its provisional id in this op's payload.
            let to = store.pendingOps().first { $0.id == op.id }?.payload.notebookId ?? op.payload.notebookId!
            try store.adoptPushed(try await api.moveNote(id: op.entityId, to: to), completing: op)

        case .purgeNote:
            try await api.purgeNote(id: op.entityId)
            try store.completeOp(op)

        case .uploadAttachment:
            guard let meta = op.payload.attachment, let bytes = cache.data(meta.id) else {
                return try store.completeOp(op)
            }
            let note = try await api.uploadAttachment(noteId: op.entityId, bytes: bytes, meta: meta)
            try store.markAttachmentUploaded(meta.id)
            try store.adoptPushed(note, completing: op)
        }
    }

    /// A note can be created in (or moved to) a notebook made offline *after* the note's own op was
    /// queued. Push that notebook's create out of turn so the note has somewhere to go.
    /// Returns true if it pushed one (ids may have been remapped).
    private func pushNotebookFirst(_ notebookId: String) async throws -> Bool {
        guard store.notebook(id: notebookId)?.pendingCreate == true,
            let nbOp = store.pendingOps().first(where: { $0.kind == .createNotebook && $0.entityId == notebookId })
        else { return false }
        try store.markInFlight(nbOp.id)
        try await perform(nbOp)
        return true
    }

    /// The server said no for good. Bring local state back in line and drop the op.
    private func resolvePermanentFailure(_ op: PendingOp, _ error: APIError) async throws {
        switch (op.kind, error) {
        case (.deleteNotebook, .conflict):
            // Not empty on the server after all: show it again; the next pull fills it in.
            try store.unhideNotebook(id: op.entityId)
        case (.deleteNotebook, .notFound):
            try store.removeNotebook(id: op.entityId)
        case (.updateNote, .forbidden), (.trashNote, .forbidden), (.restoreNote, .forbidden),
            (.moveNote, .forbidden), (.uploadAttachment, .forbidden):
            // Our role was downgraded to read: take the server's copy back.
            if let note = try? await api.getNote(id: op.entityId) {
                try store.replaceWithServer(note)
                return
            }
        default:
            // 404: gone or no longer visible (the next pull tidies up); 400/413: can never succeed.
            break
        }
        try store.completeOp(op)
    }
}

extension LocalStore {
    /// A note by id including trashed ones.
    public func anyNote(id: String) -> LocalNote? { note(id: id) }

    public func applyServerNotebook(_ nb: Notebook) throws {
        try write { db in try upsertNotebook(db, nb) }
    }
}
