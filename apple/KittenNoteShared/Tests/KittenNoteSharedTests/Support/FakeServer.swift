import Foundation

@testable import KittenNoteShared

/// An in-memory KittenNote API following docs/api.md closely enough to exercise the sync engine:
/// per-notebook change sequences, a base64url-JSON cursor, versioned updates with conflict copies,
/// idempotent creates, tombstones for purges and moves, and the presign → PUT → confirm flow.
final class FakeServer: @unchecked Sendable {
    struct Recorded: Sendable {
        var method: String
        var path: String
        var query: [String: String]
        var body: Data?

        func json() -> [String: JSONValue]? {
            body.flatMap { try? JSONDecoder().decode([String: JSONValue].self, from: $0) }
        }
    }

    let lock = NSRecursiveLock()
    let me = "user-me"
    var notebooks: [String: Notebook] = [:]
    /// notebookId → noteId → latest entry in that notebook's change feed (live, trashed or tombstone).
    var feed: [String: [String: Note]] = [:]
    var seq: [String: Int] = [:]
    var objects = Set<String>()
    var requests: [Recorded] = []
    /// While true every request fails as if offline.
    var offline = false
    /// Fail the next request whose "METHOD path" starts with the key, with a transport error.
    var dropNext: Set<String> = []
    /// Answer the next matching request with this status (after doing nothing).
    var failNext: [String: Int] = [:]
    /// Handle the next matching request, then lose the response (as if the connection dropped).
    var dropNextAfterHandling: String?
    var pageLimit = 500
    private var counter = 0

    lazy var session: URLSession = MockURLProtocol.session { [unowned self] req, body in
        try self.handle(req, body)
    }

    func api() -> APIClient {
        APIClient(baseURL: URL(string: "https://api.test")!, session: session, token: { "id-token" })
    }

    // MARK: - Seeding

    @discardableResult
    func addNotebook(_ name: String, role: Role = .owner, id: String? = nil) -> Notebook {
        lock.withLock {
            let id = id ?? ULID.newId()
            let nb = Notebook(
                id: id, name: name, ownerId: role == .owner ? me : "someone-else", role: role, seq: 0,
                createdAt: now(), updatedAt: now())
            notebooks[id] = nb
            feed[id] = feed[id] ?? [:]
            seq[id] = seq[id] ?? 0
            return nb
        }
    }

    @discardableResult
    func addNote(_ title: String, in notebookId: String, text: String = "", tags: [String] = []) -> Note {
        lock.withLock {
            let doc = DocModel.docFromPlainText(text)
            var note = Note(
                id: ULID.newId(), notebookId: notebookId, title: title, doc: doc, plainText: DocModel.plainText(of: doc),
                tags: tags, version: 1, createdAt: now(), updatedAt: now())
            write(&note)
            return note
        }
    }

    /// Simulates another device editing a note.
    func editRemotely(_ id: String, title: String) {
        lock.withLock {
            guard var note = live(id) else { return }
            note.title = title
            note.version += 1
            write(&note)
        }
    }

    func revoke(_ notebookId: String) {
        lock.withLock { _ = notebooks.removeValue(forKey: notebookId) }
    }

    func purgeRemotely(_ id: String) {
        lock.withLock {
            guard let note = live(id) else { return }
            tombstone(note)
        }
    }

    func live(_ id: String) -> Note? {
        lock.withLock {
            for (_, notes) in feed { if let n = notes[id], n.deleted != true { return n } }
            return nil
        }
    }

    func requests(_ method: String, _ prefix: String) -> [Recorded] {
        lock.withLock { requests.filter { $0.method == method && $0.path.hasPrefix(prefix) } }
    }

    // MARK: - Internals

    private func now() -> String { ISODate.now() }

    private func bump(_ notebookId: String) -> Int {
        let s = (seq[notebookId] ?? 0) + 1
        seq[notebookId] = s
        notebooks[notebookId]?.seq = s
        return s
    }

    private func write(_ note: inout Note) {
        note.seq = bump(note.notebookId)
        note.updatedAt = now()
        feed[note.notebookId, default: [:]][note.id] = note
    }

    private func tombstone(_ note: Note) {
        let t = Note(
            id: note.id, notebookId: note.notebookId, title: "", doc: DocModel.emptyDoc(), plainText: "",
            version: note.version, seq: bump(note.notebookId), createdAt: "", updatedAt: now(), deleted: true)
        feed[note.notebookId, default: [:]][note.id] = t
    }

    static func encodeCursor(_ map: [String: Int]) -> String {
        let data = try! JSONEncoder().encode(map)
        return data.base64URLEncoded()
    }

    static func decodeCursor(_ s: String?) -> [String: Int] {
        guard var s, !s.isEmpty else { return [:] }
        s = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        guard let data = Data(base64Encoded: s) else { return [:] }
        return (try? JSONDecoder().decode([String: Int].self, from: data)) ?? [:]
    }

    private func json<T: Encodable>(_ status: Int, _ value: T) -> (Int, [String: String], Data) {
        (status, ["Content-Type": "application/json"], try! JSONEncoder().encode(value))
    }

    private func error(_ status: Int, _ code: String) -> (Int, [String: String], Data) {
        json(status, ApiErrorBody(error: code, message: code))
    }

    private func decode<T: Decodable>(_ type: T.Type, _ body: Data?) -> T? {
        body.flatMap { try? JSONDecoder().decode(T.self, from: $0) }
    }

    func handle(_ req: URLRequest, _ body: Data?) throws -> (Int, [String: String], Data) {
        try lock.withLock {
            let url = req.url!
            let method = req.httpMethod ?? "GET"
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            let query = Dictionary(uniqueKeysWithValues: (comps.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            let path = url.host == "s3.test" ? "s3:\(url.path)" : url.path
            requests.append(Recorded(method: method, path: path, query: query, body: body))
            let key = "\(method) \(path)"
            if offline { throw URLError(.notConnectedToInternet) }
            if let hit = dropNext.first(where: { key.hasPrefix($0) }) {
                dropNext.remove(hit)
                throw URLError(.networkConnectionLost)
            }
            if let hit = failNext.first(where: { key.hasPrefix($0.key) }) {
                failNext.removeValue(forKey: hit.key)
                return error(hit.value, "injected")
            }
            let result = route(method, path, query, body)
            if let prefix = dropNextAfterHandling, key.hasPrefix(prefix) {
                dropNextAfterHandling = nil
                throw URLError(.networkConnectionLost)
            }
            return result
        }
    }

    private func route(_ method: String, _ path: String, _ query: [String: String], _ body: Data?) -> (
        Int, [String: String], Data
    ) {
        let parts = path.split(separator: "/").map(String.init)
        switch (method, parts.count, parts.first) {
        case ("PUT", _, _) where path.hasPrefix("s3:"):
            objects.insert(String(path.split(separator: "/").last!))
            return (200, [:], Data())

        case ("GET", 1, "sync"):
            var cursor = Self.decodeCursor(query["cursor"])
            var changed: [Note] = []
            var hasMore = false
            for nb in notebooks.values.sorted(by: { $0.id < $1.id }) {
                let since = cursor[nb.id] ?? 0
                let changes = (feed[nb.id] ?? [:]).values.filter { $0.seq > since }.sorted { $0.seq < $1.seq }
                let room = pageLimit - changed.count
                let take = Array(changes.prefix(max(0, room)))
                if changes.count > take.count { hasMore = true }
                changed += take
                cursor[nb.id] = take.last?.seq ?? since
            }
            cursor = cursor.filter { notebooks[$0.key] != nil }
            return json(
                200,
                SyncResponse(
                    notebooks: Array(notebooks.values).sorted { $0.id < $1.id }, notes: changed,
                    cursor: Self.encodeCursor(cursor), hasMore: hasMore))

        case ("POST", 1, "notebooks"):
            guard let req = decode(CreateNotebookRequest.self, body) else { return error(400, "bad_request") }
            counter += 1
            let nb = addNotebook(req.name, id: "SERVERNB\(counter)")
            return json(201, nb)

        case ("PATCH", 2, "notebooks"):
            guard var nb = notebooks[parts[1]], let req = decode(UpdateNotebookRequest.self, body) else {
                return error(404, "not_found")
            }
            guard nb.role == .owner else { return error(403, "forbidden") }
            nb.name = req.name
            notebooks[nb.id] = nb
            return json(200, nb)

        case ("DELETE", 2, "notebooks"):
            guard let nb = notebooks[parts[1]] else { return error(404, "not_found") }
            if (feed[nb.id] ?? [:]).values.contains(where: { $0.deleted != true && $0.trashedAt == nil }) {
                return error(409, "conflict")
            }
            notebooks.removeValue(forKey: nb.id)
            return (204, [:], Data())

        case ("POST", 3, "notebooks") where parts[2] == "notes":
            guard let nb = notebooks[parts[1]] else { return error(404, "not_found") }
            guard nb.role.canWrite else { return error(403, "forbidden") }
            guard let req = decode(CreateNoteRequest.self, body) else { return error(400, "bad_request") }
            if let id = req.id, let existing = live(id) { return json(200, existing) }
            var note = Note(
                id: req.id ?? ULID.newId(), notebookId: nb.id, title: req.title, doc: req.doc,
                plainText: DocModel.plainText(of: req.doc), tags: req.tags ?? [], version: 1,
                createdAt: req.createdAt ?? now(), updatedAt: now(), sourceUrl: req.sourceUrl)
            write(&note)
            return json(201, note)

        case ("GET", 2, "notes"):
            guard let note = live(parts[1]), notebooks[note.notebookId] != nil else { return error(404, "not_found") }
            return json(200, note)

        case ("PUT", 2, "notes"):
            guard var note = live(parts[1]), let nb = notebooks[note.notebookId] else { return error(404, "not_found") }
            guard nb.role.canWrite else { return error(403, "forbidden") }
            guard let req = decode(UpdateNoteRequest.self, body) else { return error(400, "bad_request") }
            if req.baseVersion != note.version {
                var copy = Note(
                    id: ULID.newId(), notebookId: note.notebookId, title: "\(req.title ?? note.title) (conflict copy)",
                    doc: req.doc ?? note.doc, plainText: DocModel.plainText(of: req.doc ?? note.doc),
                    tags: req.tags ?? note.tags, version: 1, createdAt: now(), updatedAt: now())
                write(&copy)
                return json(200, UpdateNoteResponse(note: note, conflictCopy: copy))
            }
            if let t = req.title { note.title = t }
            if let d = req.doc {
                note.doc = d
                note.plainText = DocModel.plainText(of: d)
            }
            if let t = req.tags { note.tags = t }
            if let s = req.sourceUrl { note.sourceUrl = s }
            note.version += 1
            write(&note)
            return json(200, UpdateNoteResponse(note: note, conflictCopy: nil))

        case ("DELETE", 2, "notes"):
            guard var note = live(parts[1]), notebooks[note.notebookId] != nil else { return error(404, "not_found") }
            if query["purge"] == "true" {
                guard note.trashedAt != nil else { return error(400, "bad_request") }
                tombstone(note)
                return (204, [:], Data())
            }
            note.trashedAt = now()
            note.version += 1
            write(&note)
            return json(200, note)

        case ("POST", 3, "notes") where parts[2] == "restore":
            guard var note = live(parts[1]) else { return error(404, "not_found") }
            note.trashedAt = nil
            note.version += 1
            write(&note)
            return json(200, note)

        case ("POST", 3, "notes") where parts[2] == "move":
            guard var note = live(parts[1]), let req = decode(MoveNoteRequest.self, body),
                notebooks[req.notebookId] != nil
            else { return error(404, "not_found") }
            tombstone(note)
            note.notebookId = req.notebookId
            note.version += 1
            write(&note)
            return json(200, note)

        case ("POST", 4, "notes") where parts[2] == "attachments" && parts[3] == "upload-url":
            guard live(parts[1]) != nil, let req = decode(UploadUrlRequest.self, body) else { return error(404, "not_found") }
            return json(
                200,
                UploadUrlResponse(
                    url: "https://s3.test/attachments/\(req.sha256)",
                    headers: ["Content-Type": req.mime, "x-amz-checksum-sha256": "abc"],
                    exists: objects.contains(req.sha256)))

        case ("POST", 3, "notes") where parts[2] == "attachments":
            guard var note = live(parts[1]), let req = decode(ConfirmAttachmentRequest.self, body) else {
                return error(404, "not_found")
            }
            guard objects.contains(req.sha256) else { return error(400, "bad_request") }
            note.attachments[req.sha256] = Attachment(
                id: req.sha256, mime: req.mime, size: 3, filename: req.filename, width: req.width, height: req.height)
            note.version += 1
            write(&note)
            return json(200, note)

        case ("GET", 4, "notes") where parts[2] == "attachments":
            guard let note = live(parts[1]), note.attachments[parts[3]] != nil else { return error(404, "not_found") }
            return json(200, AttachmentUrlResponse(url: "https://s3.test/get/\(parts[3])"))

        case ("GET", _, _) where path.hasPrefix("s3:/get/"):
            return (200, [:], Data("cat".utf8))

        default:
            return error(404, "not_found")
        }
    }
}
