import Foundation
import Testing

@testable import KittenNoteShared

func makeStore() throws -> LocalStore { try LocalStore(url: nil) }

func serverNotebook(_ id: String, _ name: String, role: Role = .owner, seq: Int = 0) -> Notebook {
    Notebook(id: id, name: name, ownerId: "me", role: role, seq: seq, createdAt: "2026-01-01T00:00:00.000Z",
             updatedAt: "2026-01-01T00:00:00.000Z")
}

func serverNote(
    _ id: String, in nb: String, title: String, text: String = "", tags: [String] = [], version: Int = 1, seq: Int = 1,
    updatedAt: String = "2026-01-01T00:00:00.000Z"
) -> Note {
    let doc = DocModel.docFromPlainText(text)
    return Note(id: id, notebookId: nb, title: title, doc: doc, plainText: DocModel.plainText(of: doc), tags: tags,
                version: version, seq: seq, createdAt: updatedAt, updatedAt: updatedAt)
}

@Suite("Local store")
struct StoreTests {
    @Test("FTS5 search: prefix terms, AND semantics, tags, title ranked first, trash excluded")
    func search() throws {
        let store = try makeStore()
        try store.applySyncPage(SyncResponse(
            notebooks: [serverNotebook("NB1", "Cats")],
            notes: [
                serverNote("N1", in: "NB1", title: "Boots", text: "Solid black with green eyes", updatedAt: "2026-01-01T00:00:00.000Z"),
                serverNote("N2", in: "NB1", title: "Radiators", text: "Tau loves Boots and radiators", updatedAt: "2026-01-03T00:00:00.000Z"),
                serverNote("N3", in: "NB1", title: "Mu", text: "Flops upside down", tags: ["ginger"]),
                serverNote("N4", in: "NB1", title: "Café crème", text: "Accents"),
            ], cursor: "c1", hasMore: false))

        // Title hit (N1) outranks a body hit (N2), even though N2 is newer.
        #expect(store.search("boots").map(\.id) == ["N1", "N2"])
        // Prefix match.
        #expect(store.search("radi").map(\.id) == ["N2"])
        // Every term must match.
        #expect(store.search("tau boots").map(\.id) == ["N2"])
        #expect(store.search("tau ginger").isEmpty)
        // Tags are indexed.
        #expect(store.search("ginger").map(\.id) == ["N3"])
        // Diacritics folded.
        #expect(store.search("cafe creme").map(\.id) == ["N4"])
        // FTS syntax in user input is neutralised rather than erroring.
        #expect(store.search("\"boots\" OR NEAR(").isEmpty)
        #expect(store.search("boots\"").map(\.id) == ["N1", "N2"])
        // Highlight snippet.
        #expect(store.search("green").first?.highlight?.contains("«green»") == true)

        // Edits are re-indexed via the update trigger; trashed notes drop out of normal search.
        try store.updateNote(id: "N3", doc: DocModel.docFromPlainText("Regal stare"))
        #expect(store.search("flops").isEmpty)
        #expect(store.search("regal").map(\.id) == ["N3"])
        try store.trashNote(id: "N1")
        #expect(store.search("boots").map(\.id) == ["N2"])
        #expect(store.search("boots", in: .trash).map(\.id) == ["N1"])
        // Deleting a row removes it from the index.
        try store.deleteNoteLocally(id: "N2")
        #expect(store.search("tau").isEmpty)
    }

    @Test("Lists: filters, counts, tags and shared-with-me")
    func lists() throws {
        let store = try makeStore()
        try store.applySyncPage(SyncResponse(
            notebooks: [serverNotebook("NB1", "Mine"), serverNotebook("NB2", "Mum's", role: .read)],
            notes: [
                serverNote("A", in: "NB1", title: "A", tags: ["x", "y"], updatedAt: "2026-01-01T00:00:00.000Z"),
                serverNote("B", in: "NB1", title: "B", tags: ["x"], updatedAt: "2026-01-02T00:00:00.000Z"),
                serverNote("C", in: "NB2", title: "C", updatedAt: "2026-01-03T00:00:00.000Z"),
            ], cursor: "c", hasMore: false))
        #expect(store.notes(.all).map(\.id) == ["C", "B", "A"])
        #expect(store.notes(.notebook("NB1")).map(\.id) == ["B", "A"])
        #expect(store.notes(.sharedWithMe).map(\.id) == ["C"])
        #expect(store.notes(.tag("x")).map(\.id) == ["B", "A"])
        #expect(store.tags() == [TagCount(name: "x", count: 2), TagCount(name: "y", count: 1)])
        #expect(store.notebooks().map(\.noteCount) == [2, 1])
        #expect(store.cursor == "c")
        // Read-only notebooks refuse local edits.
        #expect(throws: StoreError.readOnly) { try store.updateNote(id: "C", title: "nope") }
    }

    @Test("Outbox keeps order, coalesces updates, and keeps updates behind attachment uploads")
    func outbox() throws {
        let store = try makeStore()
        try store.applySyncPage(SyncResponse(notebooks: [serverNotebook("NB1", "Cats")],
                                             notes: [serverNote("S1", in: "NB1", title: "Synced")], cursor: "c", hasMore: false))

        // Edits to a synced note: one update op however many keystrokes.
        try store.updateNote(id: "S1", title: "S")
        try store.updateNote(id: "S1", title: "Sy")
        try store.updateNote(id: "S1", title: "Syn")
        #expect(store.pendingOps().map(\.kind) == [.updateNote])
        #expect(store.note(id: "S1")?.dirty == true)
        #expect(store.note(id: "S1")?.version == 1)

        // A new note: the queued create carries later edits, so no update op.
        let n = try store.createNote(notebookId: "NB1", title: "New")
        try store.updateNote(id: n.id, doc: DocModel.docFromPlainText("hello"))
        #expect(store.pendingOps().map(\.kind) == [.updateNote, .createNote])

        // An attachment: upload op, then the update referencing it must come *after* the upload.
        let a = Attachment(id: String(repeating: "c", count: 64), mime: "image/png", size: 3)
        try store.addAttachment(a, toNote: n.id)
        try store.updateNote(id: n.id, doc: Doc(type: "doc", content: [DocModel.image(a)]))
        #expect(store.pendingOps().map(\.kind) == [.updateNote, .createNote, .uploadAttachment, .updateNote])

        // Another edit to S1 moves its update to the back (content is read at push time anyway).
        try store.updateNote(id: "S1", title: "Sync")
        #expect(store.pendingOps().map(\.kind) == [.createNote, .uploadAttachment, .updateNote, .updateNote])
        #expect(store.pendingOps().last?.entityId == "S1")

        // An in-flight update is never replaced; a new one queues behind it.
        let inflight = store.pendingOps().last!
        try store.markInFlight(inflight.id)
        try store.updateNote(id: "S1", title: "Synced!")
        #expect(store.pendingOps().filter { $0.entityId == "S1" }.count == 2)

        // Completing ops recomputes dirty.
        for op in store.pendingOps() where op.entityId == "S1" { try store.completeOp(op) }
        #expect(store.note(id: "S1")?.dirty == false)
        #expect(store.pendingCount == 3)
    }

    @Test("Offline notebooks get provisional ids that are remapped everywhere")
    func notebookRemap() throws {
        let store = try makeStore()
        let nb = try store.createNotebook(name: "Draft", ownerId: "me")
        try store.renameNotebook(id: nb.id, name: "Drafts")
        let note = try store.createNote(notebookId: nb.id, title: "In draft")
        let other = try store.createNotebook(name: "Elsewhere", ownerId: "me")
        try store.moveNote(id: note.id, to: other.id)  // folded into the queued create
        try store.moveNote(id: note.id, to: nb.id)
        // Rename folded into the create; moves folded into the note's create.
        #expect(store.pendingOps().map(\.kind) == [.createNotebook, .createNote, .createNotebook])
        #expect(store.pendingOps().first?.payload.name == "Drafts")

        try store.remapNotebookId(from: nb.id, to: serverNotebook("REAL", "Drafts"))
        #expect(store.notebook(id: nb.id) == nil)
        #expect(store.notebook(id: "REAL")?.pendingCreate == false)
        #expect(store.note(id: note.id)?.notebookId == "REAL")
        #expect(store.pendingOps().first?.entityId == "REAL")
    }

    @Test("Deleting notebooks: must be empty; never-pushed ones vanish; pushed ones hide until confirmed")
    func deleteNotebook() throws {
        let store = try makeStore()
        let local = try store.createNotebook(name: "Temp", ownerId: "me")
        try store.deleteNotebook(id: local.id)
        #expect(store.notebooks().isEmpty)
        #expect(store.pendingOps().isEmpty)

        try store.applySyncPage(SyncResponse(notebooks: [serverNotebook("NB1", "Cats")],
                                             notes: [serverNote("S1", in: "NB1", title: "x")], cursor: "c", hasMore: false))
        #expect(throws: StoreError.notebookNotEmpty) { try store.deleteNotebook(id: "NB1") }
        try store.trashNote(id: "S1")
        try store.deleteNotebook(id: "NB1")
        #expect(store.notebooks().isEmpty)
        #expect(store.pendingOps().last?.kind == .deleteNotebook)
        try store.unhideNotebook(id: "NB1")
        #expect(store.notebooks().map(\.id) == ["NB1"])
    }

    @Test("Purging a never-pushed note leaves nothing in the outbox")
    func purgeLocal() throws {
        let store = try makeStore()
        try store.applySyncPage(SyncResponse(notebooks: [serverNotebook("NB1", "Cats")], notes: [], cursor: "c", hasMore: false))
        let n = try store.createNote(notebookId: "NB1", title: "Oops")
        try store.trashNote(id: n.id)
        try store.purgeNote(id: n.id)
        #expect(store.pendingOps().isEmpty)
        #expect(store.note(id: n.id) == nil)
    }

    @Test("The store file is shared: a second connection (the extension) sees the first's writes")
    func twoConnections() throws {
        let dir = FileManager.default.temporaryDirectory.appending(path: "kn-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appending(path: "store.sqlite")
        let app = try LocalStore(url: url, postsDarwinNotifications: false)
        let ext = try LocalStore(url: url, postsDarwinNotifications: false)
        try app.applySyncPage(SyncResponse(notebooks: [serverNotebook("NB1", "Cats")], notes: [], cursor: "c", hasMore: false))
        let shared = try ext.createNote(notebookId: "NB1", title: "From Safari", sourceUrl: "https://example.com")
        #expect(app.note(id: shared.id)?.sourceUrl == "https://example.com")
        #expect(app.pendingOps().map(\.kind) == [.createNote])
        #expect(app.search("safari").map(\.id) == [shared.id])
    }
}
