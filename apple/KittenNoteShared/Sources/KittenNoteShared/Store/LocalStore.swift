import Foundation

/// The on-device store: notebooks, notes, the outbox, the attachment index and the sync cursor.
///
/// ## Why SQLite and not SwiftData
///
/// CLAUDE.md originally said SwiftData. This uses the system SQLite3 C API directly instead, because:
///
/// - **Search needs FTS5.** SwiftData has no full-text index; `#Predicate` with `localizedStandardContains`
///   is a table scan with no ranking, prefix matching or snippets. FTS5 gives all three (bm25 with the
///   title weighted above the body, `snippet()` highlights) and stays fast at tens of thousands of notes.
/// - **Two processes share it.** The share extension writes notes and outbox ops into the same file in
///   the App Group container while the app may be running. SQLite in WAL mode with a busy timeout is
///   built for exactly that; SwiftData/Core Data across processes needs persistent-history tracking
///   and merge plumbing to avoid stale contexts.
/// - **The outbox must be strictly ordered and transactional** with the note write it belongs to
///   (create note + enqueue op in one transaction). Plain SQL makes that explicit.
/// - **No dependencies.** The system library is on every Apple platform; FTS5 and JSON1 are compiled in.
///
/// Thread safety: every call takes a recursive lock, so the store can be shared freely (it is
/// `Sendable`). Writes are grouped in transactions; after each committed write the store posts
/// `LocalStore.didChange` locally and a Darwin notification so the other process (app ⇄ extension)
/// can reload.
public final class LocalStore: @unchecked Sendable {
    public static let didChange = Notification.Name("KittenNoteLocalStoreDidChange")
    /// Cross-process change notification name (Darwin notify centre).
    public static let darwinChangeName = "com.nakomis.kittennote.store-changed"

    private let db: SQLiteConnection
    private let lock = NSRecursiveLock()
    private var txDepth = 0
    private var wroteInTx = false
    /// Set false in tests to avoid cross-talk through the Darwin notify centre.
    public var postsDarwinNotifications: Bool

    /// Opens (creating if needed) the store at `url`, or an in-memory store when `url` is nil.
    public init(url: URL?, postsDarwinNotifications: Bool = true) throws {
        if let url {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        }
        db = try SQLiteConnection(path: url?.path ?? ":memory:")
        self.postsDarwinNotifications = postsDarwinNotifications && url != nil
        try migrate()
        // Ops left "in flight" by a crash or a killed extension are simply retried.
        try db.run("UPDATE pending_ops SET in_flight = 0")
    }

    // MARK: - Schema

    static let schemaVersion = 1

    private func migrate() throws {
        let version = try db.query("PRAGMA user_version").first?.int("user_version") ?? 0
        guard version < Self.schemaVersion else { return }
        try db.execute(
            """
            BEGIN;
            CREATE TABLE IF NOT EXISTS notebooks (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                owner_id TEXT NOT NULL,
                role TEXT NOT NULL,
                seq INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                pending_create INTEGER NOT NULL DEFAULT 0,
                hidden INTEGER NOT NULL DEFAULT 0
            );
            -- pk is an explicit INTEGER PRIMARY KEY so the FTS rowid survives VACUUM.
            CREATE TABLE IF NOT EXISTS notes (
                pk INTEGER PRIMARY KEY,
                id TEXT NOT NULL UNIQUE,
                notebook_id TEXT NOT NULL,
                title TEXT NOT NULL,
                doc TEXT NOT NULL,
                plain_text TEXT NOT NULL,
                snippet TEXT NOT NULL,
                tags TEXT NOT NULL DEFAULT '[]',
                attachments TEXT NOT NULL DEFAULT '{}',
                thumbnail_id TEXT,
                version INTEGER NOT NULL DEFAULT 0,
                seq INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                trashed_at TEXT,
                source_url TEXT,
                dirty INTEGER NOT NULL DEFAULT 0,
                deleted INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS notes_notebook ON notes(notebook_id, updated_at);
            CREATE INDEX IF NOT EXISTS notes_updated ON notes(updated_at);
            CREATE TABLE IF NOT EXISTS pending_ops (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                payload TEXT NOT NULL DEFAULT '{}',
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                in_flight INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS pending_ops_entity ON pending_ops(entity_id);
            CREATE TABLE IF NOT EXISTS attachments_cache (
                sha256 TEXT PRIMARY KEY,
                note_id TEXT,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL,
                filename TEXT,
                width INTEGER,
                height INTEGER,
                uploaded INTEGER NOT NULL DEFAULT 0,
                last_access TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sync_state (
                key TEXT PRIMARY KEY,
                value TEXT
            );
            -- External-content FTS5 index over the notes table, kept in step by the triggers below.
            CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
                title, plain_text, tags,
                content = 'notes', content_rowid = 'pk',
                tokenize = 'unicode61 remove_diacritics 2'
            );
            CREATE TRIGGER IF NOT EXISTS notes_fts_ai AFTER INSERT ON notes BEGIN
                INSERT INTO notes_fts(rowid, title, plain_text, tags)
                VALUES (new.pk, new.title, new.plain_text, new.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS notes_fts_ad AFTER DELETE ON notes BEGIN
                INSERT INTO notes_fts(notes_fts, rowid, title, plain_text, tags)
                VALUES ('delete', old.pk, old.title, old.plain_text, old.tags);
            END;
            CREATE TRIGGER IF NOT EXISTS notes_fts_au AFTER UPDATE OF title, plain_text, tags ON notes BEGIN
                INSERT INTO notes_fts(notes_fts, rowid, title, plain_text, tags)
                VALUES ('delete', old.pk, old.title, old.plain_text, old.tags);
                INSERT INTO notes_fts(rowid, title, plain_text, tags)
                VALUES (new.pk, new.title, new.plain_text, new.tags);
            END;
            PRAGMA user_version = \(Self.schemaVersion);
            COMMIT;
            """)
    }

    // MARK: - Locking and transactions

    func read<T>(_ body: (SQLiteConnection) throws -> T) rethrows -> T {
        lock.lock()
        defer { lock.unlock() }
        return try body(db)
    }

    /// Runs `body` in a transaction (nested calls join the outer one) and announces the change once
    /// the outermost transaction commits.
    @discardableResult
    func write<T>(_ body: (SQLiteConnection) throws -> T) throws -> T {
        lock.lock()
        let outer = txDepth == 0
        if outer {
            do { try db.execute("BEGIN IMMEDIATE") } catch {
                lock.unlock()
                throw error
            }
        }
        txDepth += 1
        do {
            let result = try body(db)
            txDepth -= 1
            if outer { try db.execute("COMMIT") }
            lock.unlock()
            if outer { announceChange() }
            return result
        } catch {
            txDepth -= 1
            if outer { try? db.execute("ROLLBACK") }
            lock.unlock()
            throw error
        }
    }

    private func announceChange() {
        NotificationCenter.default.post(name: Self.didChange, object: self)
        if postsDarwinNotifications {
            CFNotificationCenterPostNotification(
                CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(Self.darwinChangeName as CFString), nil,
                nil, true)
        }
    }

    // MARK: - JSON helpers

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return e
    }()

    static func json<T: Encodable>(_ value: T) -> String {
        String(decoding: (try? encoder.encode(value)) ?? Data("null".utf8), as: UTF8.self)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ string: String?) -> T? {
        guard let string else { return nil }
        return try? JSONDecoder().decode(T.self, from: Data(string.utf8))
    }

    // MARK: - Sync state

    public func syncValue(_ key: String) -> String? {
        read { try? $0.query("SELECT value FROM sync_state WHERE key = ?", [key]).first?.string("value") } ?? nil
    }

    public func setSyncValue(_ key: String, _ value: String?) throws {
        try write { db in
            if let value {
                try db.run(
                    "INSERT INTO sync_state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    [key, value])
            } else {
                try db.run("DELETE FROM sync_state WHERE key = ?", [key])
            }
        }
    }

    public var cursor: String? { syncValue("cursor") }

    /// Forgets everything (sign-out, or switching user).
    public func reset() throws {
        try write { db in
            try db.execute(
                "DELETE FROM notes; DELETE FROM notebooks; DELETE FROM pending_ops; DELETE FROM attachments_cache; DELETE FROM sync_state;"
            )
        }
    }

    // MARK: - Notebooks

    static let notebookColumns = """
        n.id, n.name, n.owner_id, n.role, n.seq, n.created_at, n.updated_at, n.pending_create,
        (SELECT COUNT(*) FROM notes WHERE notebook_id = n.id AND deleted = 0 AND trashed_at IS NULL) AS note_count
        """

    static func notebook(_ r: SQLRow) -> LocalNotebook {
        LocalNotebook(
            id: r.string("id") ?? "", name: r.string("name") ?? "", ownerId: r.string("owner_id") ?? "",
            role: Role(rawValue: r.string("role") ?? "") ?? .read, seq: r.int("seq") ?? 0,
            createdAt: r.string("created_at") ?? "", updatedAt: r.string("updated_at") ?? "",
            noteCount: r.int("note_count") ?? 0, pendingCreate: r.bool("pending_create"))
    }

    /// Visible notebooks, by name.
    public func notebooks() -> [LocalNotebook] {
        read { db in
            (try? db.query(
                "SELECT \(Self.notebookColumns) FROM notebooks n WHERE n.hidden = 0 ORDER BY n.name COLLATE NOCASE"))?
                .map(Self.notebook) ?? []
        }
    }

    public func notebook(id: String) -> LocalNotebook? {
        read { db in
            (try? db.query("SELECT \(Self.notebookColumns) FROM notebooks n WHERE n.id = ?", [id]))?.first.map(Self.notebook)
        }
    }

    func upsertNotebook(_ db: SQLiteConnection, _ nb: Notebook) throws {
        try db.run(
            """
            INSERT INTO notebooks(id, name, owner_id, role, seq, created_at, updated_at, pending_create)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(id) DO UPDATE SET name = excluded.name, owner_id = excluded.owner_id, role = excluded.role,
                seq = excluded.seq, created_at = excluded.created_at, updated_at = excluded.updated_at,
                pending_create = 0
            """, [nb.id, nb.name, nb.ownerId, nb.role.rawValue, nb.seq, nb.createdAt, nb.updatedAt])
    }

    // MARK: - Notes: reading

    static func note(_ r: SQLRow) -> LocalNote {
        LocalNote(
            id: r.string("id") ?? "", notebookId: r.string("notebook_id") ?? "", title: r.string("title") ?? "",
            doc: decode(Doc.self, r.string("doc")) ?? DocModel.emptyDoc(), plainText: r.string("plain_text") ?? "",
            tags: decode([String].self, r.string("tags")) ?? [],
            attachments: decode([String: Attachment].self, r.string("attachments")) ?? [:],
            version: r.int("version") ?? 0, seq: r.int("seq") ?? 0, createdAt: r.string("created_at") ?? "",
            updatedAt: r.string("updated_at") ?? "", trashedAt: r.string("trashed_at"),
            sourceUrl: r.string("source_url"), dirty: r.bool("dirty"))
    }

    static func listItem(_ r: SQLRow) -> NoteListItem {
        NoteListItem(
            id: r.string("id") ?? "", notebookId: r.string("notebook_id") ?? "", title: r.string("title") ?? "",
            snippet: r.string("snippet") ?? "", tags: decode([String].self, r.string("tags")) ?? [],
            updatedAt: r.string("updated_at") ?? "", trashedAt: r.string("trashed_at"),
            thumbnailId: r.string("thumbnail_id"), dirty: r.bool("dirty"), highlight: r.string("highlight"))
    }

    public func note(id: String) -> LocalNote? {
        read { db in (try? db.query("SELECT * FROM notes WHERE id = ? AND deleted = 0", [id]))?.first.map(Self.note) }
    }

    private func filterClause(_ filter: NoteFilter) -> (String, [any SQLBindable]) {
        let visible = "n.deleted = 0 AND n.notebook_id IN (SELECT id FROM notebooks WHERE hidden = 0)"
        switch filter {
        case .all: return ("\(visible) AND n.trashed_at IS NULL", [])
        case .notebook(let id): return ("\(visible) AND n.trashed_at IS NULL AND n.notebook_id = ?", [id])
        case .sharedWithMe:
            return (
                "\(visible) AND n.trashed_at IS NULL AND n.notebook_id IN (SELECT id FROM notebooks WHERE role <> 'owner')",
                []
            )
        case .tag(let tag):
            return (
                "\(visible) AND n.trashed_at IS NULL AND EXISTS (SELECT 1 FROM json_each(n.tags) WHERE value = ?)", [tag]
            )
        case .trash: return ("\(visible) AND n.trashed_at IS NOT NULL", [])
        }
    }

    /// Notes for a list, newest first.
    public func notes(_ filter: NoteFilter) -> [NoteListItem] {
        let (clause, params) = filterClause(filter)
        let order = filter == .trash ? "n.trashed_at DESC" : "n.updated_at DESC"
        return read { db in
            (try? db.query(
                """
                SELECT n.id, n.notebook_id, n.title, n.snippet, n.tags, n.updated_at, n.trashed_at, n.thumbnail_id,
                       n.dirty, NULL AS highlight
                FROM notes n WHERE \(clause) ORDER BY \(order)
                """, params))?.map(Self.listItem) ?? []
        }
    }

    /// Full-text search (FTS5): every term must match title, body or tags, as a prefix; title hits rank
    /// above body hits. Returns notes newest-first within equal rank, with a «highlighted» excerpt.
    public func search(_ text: String, in filter: NoteFilter = .all, limit: Int = 200) -> [NoteListItem] {
        guard let match = Self.ftsQuery(text) else { return notes(filter) }
        let (clause, params) = filterClause(filter)
        return read { db in
            (try? db.query(
                """
                SELECT n.id, n.notebook_id, n.title, n.snippet, n.tags, n.updated_at, n.trashed_at, n.thumbnail_id,
                       n.dirty, snippet(notes_fts, 1, '«', '»', '…', 16) AS highlight
                FROM notes_fts JOIN notes n ON n.pk = notes_fts.rowid
                WHERE notes_fts MATCH ? AND \(clause)
                ORDER BY bm25(notes_fts, 10.0, 1.0, 4.0), n.updated_at DESC
                LIMIT ?
                """, [match] + params + [limit]))?.map(Self.listItem) ?? []
        }
    }

    /// Turns what the user typed into a safe FTS5 query: each whitespace-separated term becomes a
    /// quoted prefix match (`"term"*`), implicitly ANDed. Quotes are stripped so input can never be
    /// FTS syntax.
    static func ftsQuery(_ text: String) -> String? {
        let terms = text.split(whereSeparator: \.isWhitespace)
            .map { $0.replacingOccurrences(of: "\"", with: "") }
            .filter { !$0.isEmpty }
        guard !terms.isEmpty else { return nil }
        return terms.map { "\"\($0)\"*" }.joined(separator: " ")
    }

    /// Tag names across visible live notes, with counts.
    public func tags() -> [TagCount] {
        read { db in
            (try? db.query(
                """
                SELECT j.value AS name, COUNT(*) AS count
                FROM notes n, json_each(n.tags) j
                WHERE n.deleted = 0 AND n.trashed_at IS NULL
                  AND n.notebook_id IN (SELECT id FROM notebooks WHERE hidden = 0)
                GROUP BY j.value ORDER BY j.value COLLATE NOCASE
                """))?.map { TagCount(name: $0.string("name") ?? "", count: $0.int("count") ?? 0) } ?? []
        }
    }

    public func count(_ filter: NoteFilter) -> Int {
        let (clause, params) = filterClause(filter)
        return read { db in (try? db.query("SELECT COUNT(*) AS c FROM notes n WHERE \(clause)", params))?.first?.int("c") } ?? 0
    }

    // MARK: - Notes: writing rows

    /// Writes a full note row (insert or update by id). Does not touch the outbox.
    func writeNote(_ db: SQLiteConnection, _ n: LocalNote) throws {
        let thumbnail = DocModel.attachmentIds(of: n.doc).first { n.attachments[$0]?.isImage ?? false }
            ?? n.attachments.values.filter(\.isImage).map(\.id).sorted().first
        try db.run(
            """
            INSERT INTO notes(id, notebook_id, title, doc, plain_text, snippet, tags, attachments, thumbnail_id,
                              version, seq, created_at, updated_at, trashed_at, source_url, dirty, deleted)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
            ON CONFLICT(id) DO UPDATE SET
                notebook_id = excluded.notebook_id, title = excluded.title, doc = excluded.doc,
                plain_text = excluded.plain_text, snippet = excluded.snippet, tags = excluded.tags,
                attachments = excluded.attachments, thumbnail_id = excluded.thumbnail_id, version = excluded.version,
                seq = excluded.seq, created_at = excluded.created_at, updated_at = excluded.updated_at,
                trashed_at = excluded.trashed_at, source_url = excluded.source_url, dirty = excluded.dirty, deleted = 0
            """,
            [
                n.id, n.notebookId, n.title, Self.json(n.doc), n.plainText, DocModel.snippet(of: n.plainText),
                Self.json(n.tags), Self.json(n.attachments), thumbnail, n.version, n.seq, n.createdAt, n.updatedAt,
                n.trashedAt, n.sourceUrl, n.dirty,
            ])
    }

    func loadNote(_ db: SQLiteConnection, _ id: String) throws -> LocalNote? {
        try db.query("SELECT * FROM notes WHERE id = ?", [id]).first.map(Self.note)
    }

    static func local(from note: Note, dirty: Bool = false) -> LocalNote {
        LocalNote(
            id: note.id, notebookId: note.notebookId, title: note.title, doc: note.doc,
            plainText: note.plainText.isEmpty ? DocModel.plainText(of: note.doc) : note.plainText, tags: note.tags,
            attachments: note.attachments, version: note.version, seq: note.seq, createdAt: note.createdAt,
            updatedAt: note.updatedAt, trashedAt: note.trashedAt, sourceUrl: note.sourceUrl, dirty: dirty)
    }

    // MARK: - Outbox

    static func op(_ r: SQLRow) -> PendingOp? {
        guard let id = r.int("id"), let kind = PendingOpKind(rawValue: r.string("kind") ?? "") else { return nil }
        return PendingOp(
            id: Int64(id), kind: kind, entityId: r.string("entity_id") ?? "",
            payload: decode(OpPayload.self, r.string("payload")) ?? OpPayload(), attempts: r.int("attempts") ?? 0,
            lastError: r.string("last_error"), createdAt: r.string("created_at") ?? "")
    }

    /// The outbox, oldest first.
    public func pendingOps() -> [PendingOp] {
        read { db in (try? db.query("SELECT * FROM pending_ops ORDER BY id"))?.compactMap(Self.op) ?? [] }
    }

    public var pendingCount: Int {
        read { db in (try? db.query("SELECT COUNT(*) AS c FROM pending_ops"))?.first?.int("c") } ?? 0
    }

    @discardableResult
    func enqueue(_ db: SQLiteConnection, _ kind: PendingOpKind, _ entityId: String, _ payload: OpPayload = OpPayload())
        throws -> Int64
    {
        try db.run(
            "INSERT INTO pending_ops(kind, entity_id, payload, created_at) VALUES (?, ?, ?, ?)",
            [kind.rawValue, entityId, Self.json(payload), ISODate.now()])
        return db.lastInsertRowId
    }

    func hasPending(_ db: SQLiteConnection, _ entityId: String, kinds: [PendingOpKind], includeInFlight: Bool = true) throws
        -> Bool
    {
        let placeholders = kinds.map { _ in "?" }.joined(separator: ",")
        let flight = includeInFlight ? "" : " AND in_flight = 0"
        return try !db.query(
            "SELECT 1 FROM pending_ops WHERE entity_id = ? AND kind IN (\(placeholders))\(flight) LIMIT 1",
            [entityId] + kinds.map(\.rawValue)
        ).isEmpty
    }

    /// Queues an update for a note. Content isn't captured (the push reads the latest), so any earlier
    /// queued-but-not-in-flight update is dropped and a fresh one appended at the end — which also keeps
    /// it *after* any attachment uploads the new content depends on. When the note's create is still
    /// queued (not in flight) and has no attachments ahead of it, the create will carry the content and
    /// no update is needed.
    func enqueueUpdate(_ db: SQLiteConnection, noteId: String) throws {
        if try hasPending(db, noteId, kinds: [.createNote], includeInFlight: false),
            try !hasPending(db, noteId, kinds: [.uploadAttachment])
        {
            return
        }
        try db.run(
            "DELETE FROM pending_ops WHERE entity_id = ? AND kind = ? AND in_flight = 0",
            [noteId, PendingOpKind.updateNote.rawValue])
        try enqueue(db, .updateNote, noteId)
    }

    func markInFlight(_ opId: Int64) throws {
        try write { db in try db.run("UPDATE pending_ops SET in_flight = 1 WHERE id = ?", [opId]) }
    }

    /// The op succeeded (or is being abandoned): remove it and recompute the note's dirty flag.
    public func completeOp(_ op: PendingOp) throws {
        try write { db in
            try db.run("DELETE FROM pending_ops WHERE id = ?", [op.id])
            try refreshDirty(db, op.entityId)
        }
    }

    /// The op failed transiently: keep it, count the attempt.
    public func failOp(_ op: PendingOp, error: String) throws {
        try write { db in
            try db.run(
                "UPDATE pending_ops SET attempts = attempts + 1, last_error = ?, in_flight = 0 WHERE id = ?", [error, op.id])
        }
    }

    func refreshDirty(_ db: SQLiteConnection, _ noteId: String) throws {
        try db.run(
            "UPDATE notes SET dirty = EXISTS (SELECT 1 FROM pending_ops WHERE entity_id = notes.id) WHERE id = ?", [noteId])
    }

    func dropOps(_ db: SQLiteConnection, entityId: String) throws {
        try db.run("DELETE FROM pending_ops WHERE entity_id = ?", [entityId])
    }

    // MARK: - Attachment index

    public func cachedAttachment(_ sha256: String) -> CachedAttachment? {
        read { db in
            guard let r = try? db.query("SELECT * FROM attachments_cache WHERE sha256 = ?", [sha256]).first else {
                return nil
            }
            return CachedAttachment(
                attachment: Attachment(
                    id: sha256, mime: r.string("mime") ?? "application/octet-stream", size: r.int("size") ?? 0,
                    filename: r.string("filename"), width: r.int("width"), height: r.int("height")),
                noteId: r.string("note_id"), uploaded: r.bool("uploaded"))
        }
    }

    public func recordCachedAttachment(_ a: Attachment, noteId: String?, uploaded: Bool) throws {
        try write { db in
            try db.run(
                """
                INSERT INTO attachments_cache(sha256, note_id, mime, size, filename, width, height, uploaded, last_access)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(sha256) DO UPDATE SET note_id = COALESCE(excluded.note_id, note_id),
                    uploaded = MAX(uploaded, excluded.uploaded), last_access = excluded.last_access
                """, [a.id, noteId, a.mime, a.size, a.filename, a.width, a.height, uploaded, ISODate.now()])
        }
    }

    /// The note through which an attachment can be fetched (any visible note whose map holds it).
    public func noteId(forAttachment sha256: String) -> String? {
        read { db in
            (try? db.query(
                """
                SELECT n.id FROM notes n, json_each(n.attachments) j
                WHERE j.key = ? AND n.deleted = 0 LIMIT 1
                """, [sha256]))?.first?.string("id")
        }
    }
}
