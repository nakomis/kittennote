import Foundation
import Testing

@testable import KittenNoteShared

struct Harness {
    let server = FakeServer()
    let store: LocalStore
    let cache: AttachmentCache
    let engine: SyncEngine

    init() throws {
        store = try makeStore()
        cache = AttachmentCache(directory: FileManager.default.temporaryDirectory.appending(path: "kn-cache-\(UUID().uuidString)"))
        engine = SyncEngine(store: store, api: server.api(), cache: cache)
    }
}

@Suite("Sync engine")
struct SyncEngineTests {
    @Test("Pull pages through hasMore and applies notebooks and notes")
    func pullPages() async throws {
        let h = try Harness()
        let nb = h.server.addNotebook("Cats")
        for i in 0..<5 { h.server.addNote("Note \(i)", in: nb.id, text: "body \(i)") }
        h.server.pageLimit = 2

        try await h.engine.pull()

        #expect(h.store.notes(.all).count == 5)
        #expect(h.server.requests("GET", "/sync").count == 3)
        #expect(h.store.notebooks().map(\.name) == ["Cats"])
        // A second pull with the stored cursor fetches nothing new.
        try await h.engine.pull()
        #expect(h.store.notes(.all).count == 5)
    }

    @Test("Pull applies tombstones and drops revoked notebooks")
    func tombstonesAndRevocations() async throws {
        let h = try Harness()
        let mine = h.server.addNotebook("Mine")
        let shared = h.server.addNotebook("Mum's", role: .write)
        let keep = h.server.addNote("Keep", in: mine.id)
        let gone = h.server.addNote("Gone", in: mine.id)
        let sharedNote = h.server.addNote("Recipe", in: shared.id)
        try await h.engine.pull()
        #expect(h.store.notes(.all).count == 3)

        // Mum revokes the share while we have a local edit queued against it.
        try h.store.updateNote(id: sharedNote.id, title: "Edited offline")
        h.server.revoke(shared.id)
        h.server.purgeRemotely(gone.id)
        try await h.engine.pull()

        #expect(h.store.notes(.all).map(\.id) == [keep.id])
        #expect(h.store.notebook(id: shared.id) == nil)
        // Ops for notes in a revoked notebook are dropped with it.
        #expect(h.store.pendingOps().isEmpty)
    }

    @Test("A move's tombstone never deletes the note that moved")
    func moveTombstone() async throws {
        let h = try Harness()
        let a = h.server.addNotebook("A")
        let b = h.server.addNotebook("B")
        let note = h.server.addNote("Wanderer", in: a.id)
        try await h.engine.pull()

        // Moved on another device: the sync page holds the live note in B *and* a tombstone in A.
        try await { () async throws in
            var req = URLRequest(url: URL(string: "https://api.test/notes/\(note.id)/move")!)
            req.httpMethod = "POST"
            req.httpBody = try JSONEncoder().encode(MoveNoteRequest(notebookId: b.id))
            _ = try h.server.handle(req, req.httpBody)
        }()
        try await h.engine.pull()
        #expect(h.store.note(id: note.id)?.notebookId == b.id)
    }

    @Test("Offline edits queue, then push with the baseVersion they were made from")
    func offlineEditThenPush() async throws {
        let h = try Harness()
        let nb = h.server.addNotebook("Cats")
        let note = h.server.addNote("Boots", in: nb.id, text: "black")
        try await h.engine.pull()

        h.server.offline = true
        try h.store.updateNote(id: note.id, title: "Boots!", doc: DocModel.docFromPlainText("solid black"))
        try h.store.updateNote(id: note.id, tags: ["cat"])
        let created = try h.store.createNote(notebookId: nb.id, title: "Chi", doc: DocModel.docFromPlainText("tabby"))
        await h.engine.sync()
        #expect(await h.engine.status.phase == .offline)
        #expect(h.store.pendingCount == 2)
        #expect(h.store.pendingOps().first?.attempts == 1)

        h.server.offline = false
        await h.engine.sync(.manual)
        #expect(await h.engine.status.phase == .idle)
        #expect(h.store.pendingCount == 0)

        let put = try #require(h.server.requests("PUT", "/notes/\(note.id)").last?.json())
        #expect(put["baseVersion"] == 1)
        #expect(put["title"] == "Boots!")
        #expect(put["tags"] == ["cat"])
        #expect(h.server.live(note.id)?.version == 2)
        #expect(h.server.live(created.id)?.title == "Chi")
        #expect(h.store.note(id: note.id)?.version == 2)
        #expect(h.store.note(id: note.id)?.dirty == false)
        #expect(h.store.note(id: created.id)?.version == 1)
    }

    @Test("A stale baseVersion produces a conflict copy: original adopts the server, copy is inserted")
    func conflictCopy() async throws {
        let h = try Harness()
        let nb = h.server.addNotebook("Cats")
        let note = h.server.addNote("Tau", in: nb.id, text: "tuxedo")
        try await h.engine.pull()

        // Both sides edit. Our pull must not overwrite the dirty local note.
        h.server.editRemotely(note.id, title: "Tau (server)")
        try h.store.updateNote(id: note.id, title: "Tau (local)")
        try await h.engine.pull()
        #expect(h.store.note(id: note.id)?.title == "Tau (local)")

        try await h.engine.syncOnce()

        #expect(h.store.note(id: note.id)?.title == "Tau (server)")
        #expect(h.store.note(id: note.id)?.dirty == false)
        let copy = try #require(h.store.notes(.notebook(nb.id)).first { $0.title.hasSuffix("(conflict copy)") })
        #expect(copy.title == "Tau (local) (conflict copy)")
        #expect(h.store.notes(.all).count == 2)
        #expect(h.store.pendingCount == 0)
    }

    @Test("A create whose response was lost is retried with the same id and not duplicated")
    func idempotentCreateRetry() async throws {
        let h = try Harness()
        let nb = h.server.addNotebook("Cats")
        try await h.engine.pull()
        let note = try h.store.createNote(notebookId: nb.id, title: "Kappa")

        // The request reaches the server, but the response never makes it back.
        h.server.dropNextAfterHandling = "POST /notebooks/\(nb.id)/notes"
        await #expect(throws: APIError.self) { try await h.engine.push() }
        #expect(h.server.live(note.id) != nil)
        #expect(h.store.pendingOps().map(\.kind) == [.createNote])

        try await h.engine.syncOnce()
        let posts = h.server.requests("POST", "/notebooks/\(nb.id)/notes")
        #expect(posts.count == 2)
        #expect(posts.map { $0.json()?["id"] } == [.string(note.id), .string(note.id)])
        #expect(h.store.notes(.all).count == 1)
        #expect(h.store.pendingCount == 0)
        #expect(h.store.note(id: note.id)?.version == 1)
    }

    @Test("Attachments: create without the reference, presign → PUT → confirm, then the update that references it")
    func attachmentFlow() async throws {
        let h = try Harness()
        let nb = h.server.addNotebook("Cats")
        try await h.engine.pull()

        let note = try h.store.createNote(notebookId: nb.id, title: "Photo of Boots")
        let meta = try h.cache.ingest(Data("png-bytes".utf8), filename: "boots.png")
        #expect(meta.mime == "image/png")
        try h.store.addAttachment(meta, toNote: note.id)
        try h.store.updateNote(id: note.id, doc: Doc(type: "doc", content: [DocModel.paragraph(DocModel.text("Look:")), DocModel.image(meta)]))

        try await h.engine.syncOnce()

        let paths = h.server.requests.map { "\($0.method) \($0.path)" }.filter { !$0.contains("/sync") }
        #expect(paths == [
            "POST /notebooks/\(nb.id)/notes",
            "POST /notes/\(note.id)/attachments/upload-url",
            "PUT s3:/attachments/\(meta.id)",
            "POST /notes/\(note.id)/attachments",
            "PUT /notes/\(note.id)",
        ])
        // The create didn't reference the unconfirmed attachment; the final update does.
        let createBody = try #require(h.server.requests("POST", "/notebooks/").first?.body)
        #expect(DocModel.attachmentIds(of: try JSONDecoder().decode(CreateNoteRequest.self, from: createBody).doc).isEmpty)
        let server = try #require(h.server.live(note.id))
        #expect(DocModel.attachmentIds(of: server.doc) == [meta.id])
        #expect(server.attachments[meta.id] != nil)
        // The confirm bumped the version; the update used the bumped one (no conflict copy).
        #expect(h.store.notes(.all).count == 1)
        #expect(h.store.cachedAttachment(meta.id)?.uploaded == true)

        // Already-stored bytes skip the PUT.
        let second = try h.store.createNote(notebookId: nb.id, title: "Same photo")
        try h.store.addAttachment(meta, toNote: second.id)
        try await h.engine.syncOnce()
        #expect(h.server.requests("PUT", "s3:").count == 1)
    }

    @Test("Missing attachments are fetched through a referencing note and cached")
    func attachmentFetch() async throws {
        let h = try Harness()
        let nb = h.server.addNotebook("Cats")
        let note = h.server.addNote("With file", in: nb.id)
        let sha = AttachmentCache.sha256Hex(Data("cat".utf8))
        h.server.objects.insert(sha)
        var req = URLRequest(url: URL(string: "https://api.test/notes/\(note.id)/attachments")!)
        req.httpMethod = "POST"
        req.httpBody = try JSONEncoder().encode(ConfirmAttachmentRequest(sha256: sha, mime: "text/plain"))
        _ = try h.server.handle(req, req.httpBody)
        try await h.engine.pull()

        let service = AttachmentService(cache: h.cache, store: h.store, api: h.server.api())
        let url = try await service.localURL(sha)
        #expect(try Data(contentsOf: url) == Data("cat".utf8))
        #expect(h.cache.contains(sha))
        // Second time comes from the cache.
        _ = try await service.localURL(sha)
        #expect(h.server.requests("GET", "/notes/\(note.id)/attachments").count == 1)
    }

    @Test("Offline notebook + note push in dependency order and are remapped to server ids")
    func offlineNotebook() async throws {
        let h = try Harness()
        try await h.engine.pull()
        let first = try h.store.createNotebook(name: "First", ownerId: h.server.me)
        let note = try h.store.createNote(notebookId: first.id, title: "Hello")
        let later = try h.store.createNotebook(name: "Later", ownerId: h.server.me)
        try h.store.moveNote(id: note.id, to: later.id)

        try await h.engine.syncOnce()

        let server = try #require(h.server.live(note.id))
        #expect(h.server.notebooks[server.notebookId]?.name == "Later")
        #expect(h.store.note(id: note.id)?.notebookId == server.notebookId)
        #expect(Set(h.store.notebooks().map(\.id)) == Set(h.server.notebooks.keys))
        #expect(h.store.pendingCount == 0)
    }

    @Test("Trash, restore, move and purge round-trip; permanent failures don't block the queue")
    func lifecycle() async throws {
        let h = try Harness()
        let a = h.server.addNotebook("A")
        let b = h.server.addNotebook("B")
        let n1 = h.server.addNote("One", in: a.id)
        let n2 = h.server.addNote("Two", in: a.id)
        try await h.engine.pull()

        try h.store.trashNote(id: n1.id)
        try h.store.moveNote(id: n2.id, to: b.id)
        try await h.engine.syncOnce()
        #expect(h.server.live(n1.id)?.trashedAt != nil)
        #expect(h.server.live(n2.id)?.notebookId == b.id)
        #expect(h.store.note(id: n2.id)?.notebookId == b.id)

        try h.store.purgeNote(id: n1.id)
        // An op that 404s (note vanished server-side) is dropped, not retried forever.
        try h.store.updateNote(id: n2.id, title: "Renamed")
        h.server.failNext["PUT /notes/\(n2.id)"] = 404
        try await h.engine.syncOnce()
        #expect(h.server.live(n1.id) == nil)
        #expect(h.store.pendingCount == 0)
    }

    @Test("Downgraded to read: a 403 restores the server copy")
    func forbidden() async throws {
        let h = try Harness()
        let shared = h.server.addNotebook("Mum's", role: .write)
        let note = h.server.addNote("Recipe", in: shared.id)
        try await h.engine.pull()
        try h.store.updateNote(id: note.id, title: "My version")
        h.server.notebooks[shared.id]?.role = .read

        try await h.engine.syncOnce()
        #expect(h.store.note(id: note.id)?.title == "Recipe")
        #expect(h.store.notebook(id: shared.id)?.role == .read)
        #expect(h.store.pendingCount == 0)
    }

    @Test("Backoff grows exponentially and caps at five minutes")
    func backoff() {
        #expect(SyncEngine.backoff(failures: 1) == 5)
        #expect(SyncEngine.backoff(failures: 2) == 10)
        #expect(SyncEngine.backoff(failures: 4) == 40)
        #expect(SyncEngine.backoff(failures: 20) == 300)
    }

    @Test("Status reports signed-out when there is no token")
    func signedOut() async throws {
        let store = try makeStore()
        let api = APIClient(baseURL: URL(string: "https://api.test")!, session: FakeServer().session) {
            throw AuthError.signedOut
        }
        let engine = SyncEngine(store: store, api: api, cache: AttachmentCache(directory: FileManager.default.temporaryDirectory))
        await engine.sync(.manual)
        #expect(await engine.status.phase == .signedOut)
    }
}
