import Foundation

/// A notebook as the app sees it locally.
public struct LocalNotebook: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var ownerId: String
    public var role: Role
    public var seq: Int
    public var createdAt: String
    public var updatedAt: String
    /// Live (non-trashed) notes held locally.
    public var noteCount: Int
    /// Created on this device and not yet acknowledged by the server (its id is provisional).
    public var pendingCreate: Bool

    public var isShared: Bool { role != .owner }
}

/// A note as stored locally.
public struct LocalNote: Sendable, Hashable, Identifiable {
    public var id: String
    public var notebookId: String
    public var title: String
    public var doc: Doc
    public var plainText: String
    public var tags: [String]
    public var attachments: [String: Attachment]
    /// The last server version this copy is based on (0 if never on the server).
    public var version: Int
    public var seq: Int
    public var createdAt: String
    public var updatedAt: String
    public var trashedAt: String?
    public var sourceUrl: String?
    /// Has local changes not yet acknowledged by the server.
    public var dirty: Bool

    public var isTrashed: Bool { trashedAt != nil }
}

/// One row of a note list.
public struct NoteListItem: Sendable, Hashable, Identifiable {
    public var id: String
    public var notebookId: String
    public var title: String
    public var snippet: String
    public var tags: [String]
    public var updatedAt: String
    public var trashedAt: String?
    public var thumbnailId: String?
    public var dirty: Bool
    /// For search results: the text around the match, matches wrapped in «».
    public var highlight: String?
}

/// Which notes a list shows.
public enum NoteFilter: Sendable, Hashable {
    case all
    case notebook(String)
    case sharedWithMe
    case tag(String)
    case trash
}

public enum PendingOpKind: String, Sendable, Codable, CaseIterable {
    case createNotebook, renameNotebook, deleteNotebook
    case createNote, updateNote, trashNote, restoreNote, purgeNote, moveNote
    case uploadAttachment
}

/// Extra data an outbox op needs. Note content is *not* captured here: create/update ops send the
/// note's current local state at push time, so a burst of edits costs one request.
public struct OpPayload: Codable, Sendable, Hashable {
    public var name: String?
    public var notebookId: String?
    public var attachment: Attachment?

    public init(name: String? = nil, notebookId: String? = nil, attachment: Attachment? = nil) {
        self.name = name
        self.notebookId = notebookId
        self.attachment = attachment
    }
}

/// One entry in the outbox. Pushed strictly in `id` order.
public struct PendingOp: Sendable, Hashable, Identifiable {
    public var id: Int64
    public var kind: PendingOpKind
    /// Note id, or notebook id for notebook ops.
    public var entityId: String
    public var payload: OpPayload
    public var attempts: Int
    public var lastError: String?
    public var createdAt: String
}

public struct CachedAttachment: Sendable, Hashable {
    public var attachment: Attachment
    public var noteId: String?
    public var uploaded: Bool
}
