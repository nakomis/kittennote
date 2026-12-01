import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Attachment bytes on disk, keyed by SHA-256, in the App Group container (so the share extension's
/// captures are there for the app to upload). Content-addressed like the server: the same bytes
/// are stored once however many notes use them.
public struct AttachmentCache: Sendable {
    public let directory: URL

    public init(directory: URL = SharedContainer.attachmentsDirectory()) {
        self.directory = directory
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    public static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    public func fileURL(_ sha256: String) -> URL { directory.appending(path: sha256) }

    public func contains(_ sha256: String) -> Bool { FileManager.default.fileExists(atPath: fileURL(sha256).path) }

    public func data(_ sha256: String) -> Data? { try? Data(contentsOf: fileURL(sha256)) }

    /// Stores bytes (verifying them against `expected` when given) and returns their hash.
    @discardableResult
    public func store(_ data: Data, expected: String? = nil) throws -> String {
        let sha = Self.sha256Hex(data)
        if let expected, expected != sha { throw APIError.decoding("attachment hash mismatch") }
        if !contains(sha) { try data.write(to: fileURL(sha), options: .atomic) }
        return sha
    }

    /// Stores bytes and describes them: hash, MIME type, size and (for images) pixel dimensions.
    public func ingest(_ data: Data, filename: String?, mime: String? = nil) throws -> Attachment {
        let sha = try store(data)
        let type = mime ?? Self.mimeType(for: data, filename: filename)
        var width: Int?
        var height: Int?
        if type.hasPrefix("image/"), let src = CGImageSourceCreateWithData(data as CFData, nil),
            let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any]
        {
            width = props[kCGImagePropertyPixelWidth] as? Int
            height = props[kCGImagePropertyPixelHeight] as? Int
        }
        return Attachment(id: sha, mime: type, size: data.count, filename: filename, width: width, height: height)
    }

    public static func mimeType(for data: Data, filename: String?) -> String {
        if let ext = filename.map({ ($0 as NSString).pathExtension }), !ext.isEmpty,
            let type = UTType(filenameExtension: ext.lowercased())?.preferredMIMEType
        {
            return type
        }
        let bytes = [UInt8](data.prefix(8))
        if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47]) { return "image/png" }
        if bytes.starts(with: [0xFF, 0xD8, 0xFF]) { return "image/jpeg" }
        if bytes.starts(with: [0x47, 0x49, 0x46]) { return "image/gif" }
        if bytes.starts(with: [0x25, 0x50, 0x44, 0x46]) { return "application/pdf" }
        return "application/octet-stream"
    }
}

/// Resolves attachment bytes: from the disk cache, else fetched through a note that references them
/// (`GET /notes/{id}/attachments/{sha}` → presigned GET) and cached.
public actor AttachmentService {
    public let cache: AttachmentCache
    private let store: LocalStore
    private let api: APIClient
    private var inFlight: [String: Task<URL, Error>] = [:]

    public init(cache: AttachmentCache, store: LocalStore, api: APIClient) {
        self.cache = cache
        self.store = store
        self.api = api
    }

    /// A local file URL for the attachment, downloading it if needed.
    public func localURL(_ sha256: String, noteId: String? = nil) async throws -> URL {
        if cache.contains(sha256) { return cache.fileURL(sha256) }
        if let task = inFlight[sha256] { return try await task.value }
        guard let via = noteId ?? store.noteId(forAttachment: sha256) else {
            throw APIError.notFound(code: "not_found", message: "No note references this attachment")
        }
        let cache = cache
        let api = api
        let store = store
        let task = Task<URL, Error> {
            let data = try await api.downloadAttachment(noteId: via, sha256: sha256)
            try cache.store(data, expected: sha256)
            let note = store.note(id: via)
            if let meta = note?.attachments[sha256] {
                try? store.recordCachedAttachment(meta, noteId: via, uploaded: true)
            }
            return cache.fileURL(sha256)
        }
        inFlight[sha256] = task
        defer { inFlight[sha256] = nil }
        return try await task.value
    }

    public func mimeType(_ sha256: String) -> String {
        store.cachedAttachment(sha256)?.attachment.mime
            ?? store.noteId(forAttachment: sha256).flatMap { store.note(id: $0)?.attachments[sha256]?.mime }
            ?? AttachmentCache.mimeType(for: cache.data(sha256)?.prefix(8) ?? Data(), filename: nil)
    }
}
