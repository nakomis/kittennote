import Foundation

/// Typed errors from the KittenNote API (docs/api.md). The API answers 404 for anything the caller
/// can't see (never 403), and 403 only for "you can see it but your role can't do that".
public enum APIError: Error, Sendable, Equatable, LocalizedError {
    case badRequest(code: String, message: String)
    /// No usable ID token, or the API rejected it.
    case unauthorised
    case forbidden(message: String)
    case notFound(code: String, message: String)
    case conflict(message: String)
    case tooLarge(message: String)
    case server(status: Int, message: String)
    /// Offline, DNS, timeout, TLS… the request may not have reached the API.
    case transport(String)
    case decoding(String)

    /// Worth retrying later (and therefore worth keeping the outbox op for).
    public var isTransient: Bool {
        switch self {
        case .transport, .server, .unauthorised: true
        default: false
        }
    }

    public var errorDescription: String? {
        switch self {
        case .badRequest(_, let m): m
        case .unauthorised: "You're signed out. Sign in again to sync."
        case .forbidden(let m): m.isEmpty ? "You don't have permission to do that." : m
        case .notFound(_, let m): m.isEmpty ? "Not found." : m
        case .conflict(let m): m
        case .tooLarge(let m): m.isEmpty ? "That's too large." : m
        case .server(let s, let m): "Server error \(s): \(m)"
        case .transport(let m): "Couldn't reach KittenNote: \(m)"
        case .decoding(let m): "Unexpected response: \(m)"
        }
    }
}

/// Supplies a current Cognito **ID** token (the API wants `email`, which access tokens lack).
public typealias TokenProvider = @Sendable () async throws -> String

/// async/await client for every route in docs/api.md.
public struct APIClient: Sendable {
    public let baseURL: URL
    public let session: URLSession
    private let token: TokenProvider

    public init(baseURL: URL, session: URLSession = .shared, token: @escaping TokenProvider) {
        self.baseURL = baseURL
        self.session = session
        self.token = token
    }

    // MARK: - Core

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return e
    }()

    func url(_ path: String, query: [String: String?] = [:]) -> URL {
        var comps = URLComponents(url: baseURL.appending(path: path), resolvingAgainstBaseURL: false)!
        let items = query.compactMap { k, v in v.flatMap { $0.isEmpty ? nil : URLQueryItem(name: k, value: $0) } }
            .sorted { $0.name < $1.name }
        if !items.isEmpty { comps.queryItems = items }
        return comps.url!
    }

    /// Sends a request and returns the raw body; maps HTTP errors to `APIError`.
    @discardableResult
    func send(_ method: String, _ path: String, body: Data? = nil, query: [String: String?] = [:]) async throws -> Data {
        let bearer: String
        do { bearer = try await token() } catch let e as APIError { throw e } catch { throw APIError.unauthorised }

        var req = URLRequest(url: url(path, query: query))
        req.httpMethod = method
        req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (200..<300).contains(status) { return data }
        let err = try? JSONDecoder().decode(ApiErrorBody.self, from: data)
        let code = err?.error ?? "http_error"
        let message = err?.message ?? "\(method) \(path) failed with \(status)"
        switch status {
        case 400: throw APIError.badRequest(code: code, message: message)
        case 401: throw APIError.unauthorised
        case 403: throw APIError.forbidden(message: message)
        case 404: throw APIError.notFound(code: code, message: message)
        case 409: throw APIError.conflict(message: message)
        case 413: throw APIError.tooLarge(message: message)
        default: throw APIError.server(status: status, message: message)
        }
    }

    func request<T: Decodable>(
        _ method: String, _ path: String, query: [String: String?] = [:], as: T.Type = T.self
    ) async throws -> T {
        try decode(await send(method, path, query: query))
    }

    func request<T: Decodable, B: Encodable>(
        _ method: String, _ path: String, body: B, query: [String: String?] = [:], as: T.Type = T.self
    ) async throws -> T {
        let data: Data
        do { data = try Self.encoder.encode(body) } catch { throw APIError.decoding("encode: \(error)") }
        return try decode(await send(method, path, body: data, query: query))
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw APIError.decoding(String(describing: error)) }
    }

    // MARK: - Me

    public func me() async throws -> User { try await request("GET", "/me") }

    // MARK: - Notebooks

    public func listNotebooks() async throws -> [Notebook] {
        try await request("GET", "/notebooks", as: Items<Notebook>.self).items
    }

    public func createNotebook(name: String) async throws -> Notebook {
        try await request("POST", "/notebooks", body: CreateNotebookRequest(name: name))
    }

    public func renameNotebook(id: String, name: String) async throws -> Notebook {
        try await request("PATCH", "/notebooks/\(id)", body: UpdateNotebookRequest(name: name))
    }

    public func deleteNotebook(id: String) async throws {
        try await send("DELETE", "/notebooks/\(id)")
    }

    // MARK: - Notes

    public func listNotes(notebookId: String, tag: String? = nil) async throws -> [NoteSummary] {
        try await request("GET", "/notebooks/\(notebookId)/notes", query: ["tag": tag], as: Items<NoteSummary>.self).items
    }

    /// Idempotent on `body.id`: sending the same id again returns the existing note.
    public func createNote(notebookId: String, _ body: CreateNoteRequest) async throws -> Note {
        try await request("POST", "/notebooks/\(notebookId)/notes", body: body)
    }

    public func getNote(id: String) async throws -> Note { try await request("GET", "/notes/\(id)") }

    public func updateNote(id: String, _ body: UpdateNoteRequest) async throws -> UpdateNoteResponse {
        try await request("PUT", "/notes/\(id)", body: body)
    }

    public func trashNote(id: String) async throws -> Note { try await request("DELETE", "/notes/\(id)") }

    public func restoreNote(id: String) async throws -> Note { try await request("POST", "/notes/\(id)/restore") }

    public func purgeNote(id: String) async throws {
        try await send("DELETE", "/notes/\(id)", query: ["purge": "true"])
    }

    public func moveNote(id: String, to notebookId: String) async throws -> Note {
        try await request("POST", "/notes/\(id)/move", body: MoveNoteRequest(notebookId: notebookId))
    }

    public func listTrash() async throws -> [NoteSummary] {
        try await request("GET", "/trash", as: Items<NoteSummary>.self).items
    }

    // MARK: - Tags

    public func listTags() async throws -> [TagCount] {
        try await request("GET", "/tags", as: Items<TagCount>.self).items
    }

    public func renameTag(from: String, to: String) async throws -> Int {
        struct Body: Encodable { let from: String; let to: String }
        struct Res: Decodable { let updated: Int }
        return try await request("POST", "/tags/rename", body: Body(from: from, to: to), as: Res.self).updated
    }

    // MARK: - Attachments

    public func attachmentUploadUrl(noteId: String, _ body: UploadUrlRequest) async throws -> UploadUrlResponse {
        try await request("POST", "/notes/\(noteId)/attachments/upload-url", body: body)
    }

    public func confirmAttachment(noteId: String, _ body: ConfirmAttachmentRequest) async throws -> Note {
        try await request("POST", "/notes/\(noteId)/attachments", body: body)
    }

    public func attachmentURL(noteId: String, sha256: String) async throws -> URL {
        let res: AttachmentUrlResponse = try await request("GET", "/notes/\(noteId)/attachments/\(sha256)")
        guard let url = URL(string: res.url) else { throw APIError.decoding("bad attachment url") }
        return url
    }

    /// Presign → PUT (unless the bytes are already stored) → confirm. Returns the updated note.
    public func uploadAttachment(noteId: String, bytes: Data, meta: Attachment) async throws -> Note {
        let presign = try await attachmentUploadUrl(
            noteId: noteId, UploadUrlRequest(sha256: meta.id, mime: meta.mime, size: bytes.count))
        if !presign.exists {
            guard let url = URL(string: presign.url) else { throw APIError.decoding("bad upload url") }
            var put = URLRequest(url: url)
            put.httpMethod = "PUT"
            for (k, v) in presign.headers { put.setValue(v, forHTTPHeaderField: k) }
            let response: URLResponse
            do { (_, response) = try await session.upload(for: put, from: bytes) } catch {
                throw APIError.transport(error.localizedDescription)
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status) else {
                throw status >= 500
                    ? APIError.server(status: status, message: "Attachment upload failed")
                    : APIError.badRequest(code: "upload_failed", message: "Attachment upload failed (\(status))")
            }
        }
        return try await confirmAttachment(
            noteId: noteId,
            ConfirmAttachmentRequest(
                sha256: meta.id, mime: meta.mime, filename: meta.filename, width: meta.width, height: meta.height))
    }

    /// Downloads attachment bytes via a presigned GET (no bearer token — the URL is the credential).
    public func downloadAttachment(noteId: String, sha256: String) async throws -> Data {
        let url = try await attachmentURL(noteId: noteId, sha256: sha256)
        do {
            let (data, response) = try await session.data(from: url)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status) else { throw APIError.server(status: status, message: "Download failed") }
            return data
        } catch let e as APIError { throw e } catch { throw APIError.transport(error.localizedDescription) }
    }

    // MARK: - Sharing

    public func listShares(notebookId: String) async throws -> [Share] {
        try await request("GET", "/notebooks/\(notebookId)/shares", as: Items<Share>.self).items
    }

    public func putShare(notebookId: String, email: String, role: ShareRole) async throws -> Share {
        try await request("PUT", "/notebooks/\(notebookId)/shares", body: PutShareRequest(email: email, role: role))
    }

    public func deleteShare(notebookId: String, userId: String) async throws {
        try await send("DELETE", "/notebooks/\(notebookId)/shares/\(userId)")
    }

    // MARK: - Search & sync

    public func search(_ q: String, notebookId: String? = nil, tag: String? = nil, limit: Int? = nil) async throws
        -> [SearchResult]
    {
        try await request(
            "GET", "/search", query: ["q": q, "notebookId": notebookId, "tag": tag, "limit": limit.map(String.init)],
            as: Items<SearchResult>.self
        ).items
    }

    public func sync(cursor: String?, limit: Int? = nil) async throws -> SyncResponse {
        try await request("GET", "/sync", query: ["cursor": cursor, "limit": limit.map(String.init)])
    }
}
