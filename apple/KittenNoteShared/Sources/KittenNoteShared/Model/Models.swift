import Foundation

// Swift mirrors of the wire contract in packages/core/src/types.ts — change both together.
//
// Timestamps stay ISO-8601 strings, exactly as on the wire: they sort lexicographically, and
// keeping them as strings means a round trip never reformats them. Use `ISODate.parse` to display.

public enum Role: String, Codable, Sendable, Hashable, CaseIterable {
    case owner, write, read

    public var canWrite: Bool { self != .read }
}

public enum ShareRole: String, Codable, Sendable, Hashable, CaseIterable {
    case write, read
}

public struct User: Codable, Sendable, Hashable {
    public var id: String
    public var email: String
    public var displayName: String?
}

public struct Notebook: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var ownerId: String
    public var role: Role
    public var seq: Int
    public var createdAt: String
    public var updatedAt: String
    public var deleted: Bool?
    public var noteCount: Int?

    public init(
        id: String, name: String, ownerId: String, role: Role, seq: Int = 0, createdAt: String,
        updatedAt: String, deleted: Bool? = nil, noteCount: Int? = nil
    ) {
        self.id = id
        self.name = name
        self.ownerId = ownerId
        self.role = role
        self.seq = seq
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.deleted = deleted
        self.noteCount = noteCount
    }
}

public struct Attachment: Codable, Sendable, Hashable, Identifiable {
    /// Lowercase hex SHA-256 of the bytes.
    public var id: String
    public var mime: String
    public var size: Int
    public var filename: String?
    public var width: Int?
    public var height: Int?

    public init(id: String, mime: String, size: Int, filename: String? = nil, width: Int? = nil, height: Int? = nil) {
        self.id = id
        self.mime = mime
        self.size = size
        self.filename = filename
        self.width = width
        self.height = height
    }

    public var isImage: Bool { mime.hasPrefix("image/") }
}

public struct NoteSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var notebookId: String
    public var title: String
    public var snippet: String
    public var tags: [String]
    public var version: Int
    public var createdAt: String
    public var updatedAt: String
    public var trashedAt: String?
    public var sourceUrl: String?
    public var thumbnailId: String?
}

public struct Note: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var notebookId: String
    public var title: String
    public var doc: Doc
    public var plainText: String
    public var tags: [String]
    public var attachments: [String: Attachment]
    public var version: Int
    public var seq: Int
    public var createdAt: String
    public var updatedAt: String
    public var trashedAt: String?
    public var sourceUrl: String?
    /// Set on a sync tombstone after a purge or move-out; nothing else is meaningful then.
    public var deleted: Bool?

    public init(
        id: String, notebookId: String, title: String, doc: Doc, plainText: String, tags: [String] = [],
        attachments: [String: Attachment] = [:], version: Int, seq: Int = 0, createdAt: String, updatedAt: String,
        trashedAt: String? = nil, sourceUrl: String? = nil, deleted: Bool? = nil
    ) {
        self.id = id
        self.notebookId = notebookId
        self.title = title
        self.doc = doc
        self.plainText = plainText
        self.tags = tags
        self.attachments = attachments
        self.version = version
        self.seq = seq
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.trashedAt = trashedAt
        self.sourceUrl = sourceUrl
        self.deleted = deleted
    }

    enum CodingKeys: String, CodingKey {
        case id, notebookId, title, doc, plainText, tags, attachments, version, seq, createdAt, updatedAt,
            trashedAt, sourceUrl, deleted
    }

    /// Lenient for tombstones, which carry little beyond `id`, `notebookId`, `seq` and `deleted`.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        notebookId = try c.decode(String.self, forKey: .notebookId)
        deleted = try c.decodeIfPresent(Bool.self, forKey: .deleted)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        doc = try c.decodeIfPresent(Doc.self, forKey: .doc) ?? DocModel.emptyDoc()
        plainText = try c.decodeIfPresent(String.self, forKey: .plainText) ?? ""
        tags = try c.decodeIfPresent([String].self, forKey: .tags) ?? []
        attachments = try c.decodeIfPresent([String: Attachment].self, forKey: .attachments) ?? [:]
        version = try c.decodeIfPresent(Int.self, forKey: .version) ?? 0
        seq = try c.decodeIfPresent(Int.self, forKey: .seq) ?? 0
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
        trashedAt = try c.decodeIfPresent(String.self, forKey: .trashedAt)
        sourceUrl = try c.decodeIfPresent(String.self, forKey: .sourceUrl)
    }

    public var isTombstone: Bool { deleted == true }
}

public struct Share: Codable, Sendable, Hashable, Identifiable {
    public var notebookId: String
    public var userId: String
    public var email: String
    public var role: ShareRole
    public var createdAt: String

    public var id: String { userId }
}

// MARK: - Requests

public struct CreateNotebookRequest: Codable, Sendable, Hashable {
    public var name: String
    public init(name: String) { self.name = name }
}

public typealias UpdateNotebookRequest = CreateNotebookRequest

public struct CreateNoteRequest: Codable, Sendable, Hashable {
    public var id: String?
    public var title: String
    public var doc: Doc
    public var tags: [String]?
    public var sourceUrl: String?
    public var createdAt: String?
    public var updatedAt: String?

    public init(
        id: String? = nil, title: String, doc: Doc, tags: [String]? = nil, sourceUrl: String? = nil,
        createdAt: String? = nil, updatedAt: String? = nil
    ) {
        self.id = id
        self.title = title
        self.doc = doc
        self.tags = tags
        self.sourceUrl = sourceUrl
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct UpdateNoteRequest: Codable, Sendable, Hashable {
    public var baseVersion: Int
    public var title: String?
    public var doc: Doc?
    public var tags: [String]?
    /// Three states, as on the wire: absent (`nil`) leaves it alone, `.some(nil)` clears it
    /// (encoded as JSON `null`), `.some(url)` sets it.
    public var sourceUrl: String??

    public init(baseVersion: Int, title: String? = nil, doc: Doc? = nil, tags: [String]? = nil, sourceUrl: String?? = nil) {
        self.baseVersion = baseVersion
        self.title = title
        self.doc = doc
        self.tags = tags
        self.sourceUrl = sourceUrl
    }

    enum CodingKeys: String, CodingKey { case baseVersion, title, doc, tags, sourceUrl }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        baseVersion = try c.decode(Int.self, forKey: .baseVersion)
        title = try c.decodeIfPresent(String.self, forKey: .title)
        doc = try c.decodeIfPresent(Doc.self, forKey: .doc)
        tags = try c.decodeIfPresent([String].self, forKey: .tags)
        if c.contains(.sourceUrl) {
            sourceUrl = .some(try c.decodeIfPresent(String.self, forKey: .sourceUrl))
        } else {
            sourceUrl = nil
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(baseVersion, forKey: .baseVersion)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(doc, forKey: .doc)
        try c.encodeIfPresent(tags, forKey: .tags)
        switch sourceUrl {
        case .none: break
        case .some(.none): try c.encodeNil(forKey: .sourceUrl)
        case .some(.some(let url)): try c.encode(url, forKey: .sourceUrl)
        }
    }
}

public struct UpdateNoteResponse: Codable, Sendable, Hashable {
    public var note: Note
    /// Present when baseVersion was stale: the caller's edit was saved as this new note instead.
    public var conflictCopy: Note?
}

public struct MoveNoteRequest: Codable, Sendable, Hashable {
    public var notebookId: String
}

public struct UploadUrlRequest: Codable, Sendable, Hashable {
    public var sha256: String
    public var mime: String
    public var size: Int
}

public struct UploadUrlResponse: Codable, Sendable, Hashable {
    public var url: String
    public var headers: [String: String]
    public var exists: Bool
}

public struct ConfirmAttachmentRequest: Codable, Sendable, Hashable {
    public var sha256: String
    public var mime: String
    public var filename: String?
    public var width: Int?
    public var height: Int?
}

public struct AttachmentUrlResponse: Codable, Sendable, Hashable {
    public var url: String
}

public struct PutShareRequest: Codable, Sendable, Hashable {
    public var email: String
    public var role: ShareRole
    public init(email: String, role: ShareRole) {
        self.email = email
        self.role = role
    }
}

public struct SearchResult: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var notebookId: String
    public var title: String
    public var snippet: String
    public var tags: [String]
    public var version: Int
    public var createdAt: String
    public var updatedAt: String
    public var trashedAt: String?
    public var sourceUrl: String?
    public var thumbnailId: String?
    public var highlight: String
    public var score: Double
}

public struct TagCount: Codable, Sendable, Hashable, Identifiable {
    public var name: String
    public var count: Int
    public var id: String { name }
    public init(name: String, count: Int) {
        self.name = name
        self.count = count
    }
}

public struct SyncResponse: Codable, Sendable, Hashable {
    public var notebooks: [Notebook]
    public var notes: [Note]
    public var cursor: String
    public var hasMore: Bool
}

public struct ApiErrorBody: Codable, Sendable, Hashable {
    public var error: String
    public var message: String
}

struct Items<T: Decodable & Sendable>: Decodable, Sendable {
    var items: [T]
}

// MARK: - Dates

public enum ISODate {
    /// Now, in the wire format (`2026-12-01T15:17:00.000Z`).
    public static func now(_ date: Date = Date()) -> String {
        formatter(fractional: true).string(from: date)
    }

    public static func parse(_ string: String) -> Date? {
        formatter(fractional: true).date(from: string) ?? formatter(fractional: false).date(from: string)
    }

    // ISO8601DateFormatter isn't Sendable, so make one per call rather than sharing a static.
    private static func formatter(fractional: Bool) -> ISO8601DateFormatter {
        let f = ISO8601DateFormatter()
        f.formatOptions = fractional ? [.withInternetDateTime, .withFractionalSeconds] : [.withInternetDateTime]
        f.timeZone = TimeZone(identifier: "UTC")
        return f
    }
}
