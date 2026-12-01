import Foundation

public enum StoreError: Error, Sendable, Equatable, LocalizedError {
    case notFound
    case readOnly
    case notebookNotEmpty

    public var errorDescription: String? {
        switch self {
        case .notFound: "That note or notebook no longer exists."
        case .readOnly: "This notebook is shared with you read-only."
        case .notebookNotEmpty: "Move or trash this notebook's notes first."
        }
    }
}

/// Local edits. Each writes the store and appends its outbox op in one transaction, so a crash can
/// never leave a change that won't sync (or an op for a change that didn't happen). They all work
/// offline; the sync engine pushes the outbox later.
extension LocalStore {
    // MARK: Notebooks

    /// Creates a notebook with a provisional local id; the server assigns the real id on push and
    /// `remapNotebookId` rewrites every reference.
    @discardableResult
    public func createNotebook(name: String, ownerId: String) throws -> LocalNotebook {
        let id = ULID.newId()
        let now = ISODate.now()
        try write { db in
            try db.run(
                """
                INSERT INTO notebooks(id, name, owner_id, role, seq, created_at, updated_at, pending_create)
                VALUES (?, ?, ?, 'owner', 0, ?, ?, 1)
                """, [id, name, ownerId, now, now])
            try enqueue(db, .createNotebook, id, OpPayload(name: name))
        }
        return notebook(id: id)!
    }

    public func renameNotebook(id: String, name: String) throws {
        try write { db in
            guard let nb = try db.query("SELECT role, pending_create FROM notebooks WHERE id = ?", [id]).first else {
                throw StoreError.notFound
            }
            guard nb.string("role") == Role.owner.rawValue else { throw StoreError.readOnly }
            try db.run("UPDATE notebooks SET name = ?, updated_at = ? WHERE id = ?", [name, ISODate.now(), id])
            if nb.bool("pending_create") {
                // Not on the server yet: fold the new name into the queued create.
                try db.run(
                    "UPDATE pending_ops SET payload = ? WHERE entity_id = ? AND kind = ? AND in_flight = 0",
                    [Self.json(OpPayload(name: name)), id, PendingOpKind.createNotebook.rawValue])
                if db.changes > 0 { return }
            }
            try db.run(
                "DELETE FROM pending_ops WHERE entity_id = ? AND kind = ? AND in_flight = 0",
                [id, PendingOpKind.renameNotebook.rawValue])
            try enqueue(db, .renameNotebook, id, OpPayload(name: name))
        }
    }

    /// Deletes an empty notebook (trashed notes are fine — the server purges with it). Hidden locally
    /// until the server agrees; if it refuses (409) the notebook reappears.
    public func deleteNotebook(id: String) throws {
        try write { db in
            guard let nb = try db.query("SELECT role, pending_create FROM notebooks WHERE id = ?", [id]).first else {
                throw StoreError.notFound
            }
            guard nb.string("role") == Role.owner.rawValue else { throw StoreError.readOnly }
            let live = try db.query(
                "SELECT COUNT(*) AS c FROM notes WHERE notebook_id = ? AND deleted = 0 AND trashed_at IS NULL", [id]
            ).first?.int("c") ?? 0
            guard live == 0 else { throw StoreError.notebookNotEmpty }
            if nb.bool("pending_create"),
                try hasPending(db, id, kinds: [.createNotebook], includeInFlight: false)
            {
                // Never reached the server: just forget it.
                try db.run("DELETE FROM pending_ops WHERE entity_id = ? OR entity_id IN (SELECT id FROM notes WHERE notebook_id = ?)", [id, id])
                try db.run("DELETE FROM notes WHERE notebook_id = ?", [id])
                try db.run("DELETE FROM notebooks WHERE id = ?", [id])
                return
            }
            try db.run("UPDATE notebooks SET hidden = 1 WHERE id = ?", [id])
            try enqueue(db, .deleteNotebook, id)
        }
    }

    func requireWritable(_ db: SQLiteConnection, notebookId: String) throws {
        guard let role = try db.query("SELECT role FROM notebooks WHERE id = ?", [notebookId]).first?.string("role")
        else { throw StoreError.notFound }
        guard Role(rawValue: role)?.canWrite ?? false else { throw StoreError.readOnly }
    }

    // MARK: Notes

    /// Creates a note with a client-generated ULID (so a retried push is idempotent).
    @discardableResult
    public func createNote(
        notebookId: String, title: String, doc: Doc = DocModel.emptyDoc(), tags: [String] = [], sourceUrl: String? = nil,
        id: String = ULID.newId()
    ) throws -> LocalNote {
        let now = ISODate.now()
        let note = LocalNote(
            id: id, notebookId: notebookId, title: title, doc: doc, plainText: DocModel.plainText(of: doc), tags: tags,
            attachments: [:], version: 0, seq: 0, createdAt: now, updatedAt: now, trashedAt: nil, sourceUrl: sourceUrl,
            dirty: true)
        try write { db in
            try requireWritable(db, notebookId: notebookId)
            try writeNote(db, note)
            try enqueue(db, .createNote, id)
        }
        return note
    }

    /// Saves an edit from the editor/title field/tag editor. Only the given fields change.
    public func updateNote(
        id: String, title: String? = nil, doc: Doc? = nil, plainText: String? = nil, tags: [String]? = nil,
        sourceUrl: String?? = nil
    ) throws {
        try write { db in
            guard var note = try loadNote(db, id) else { throw StoreError.notFound }
            try requireWritable(db, notebookId: note.notebookId)
            if let title { note.title = title }
            if let doc {
                note.doc = doc
                note.plainText = plainText ?? DocModel.plainText(of: doc)
            }
            if let tags { note.tags = Self.normaliseTags(tags) }
            if let sourceUrl { note.sourceUrl = sourceUrl }
            note.updatedAt = ISODate.now()
            note.dirty = true
            try writeNote(db, note)
            try enqueueUpdate(db, noteId: id)
        }
    }

    static func normaliseTags(_ tags: [String]) -> [String] {
        var seen = Set<String>()
        return tags.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0.lowercased()).inserted }
    }

    public func trashNote(id: String) throws {
        try write { db in
            guard try loadNote(db, id) != nil else { throw StoreError.notFound }
            try db.run("UPDATE notes SET trashed_at = ?, dirty = 1 WHERE id = ?", [ISODate.now(), id])
            try enqueue(db, .trashNote, id)
        }
    }

    public func restoreNote(id: String) throws {
        try write { db in
            guard try loadNote(db, id) != nil else { throw StoreError.notFound }
            try db.run("UPDATE notes SET trashed_at = NULL, dirty = 1 WHERE id = ?", [id])
            try enqueue(db, .restoreNote, id)
        }
    }

    /// Deletes a trashed note for good.
    public func purgeNote(id: String) throws {
        try write { db in
            let neverPushed = try hasPending(db, id, kinds: [.createNote], includeInFlight: false)
            try dropOps(db, entityId: id)
            try db.run("DELETE FROM notes WHERE id = ?", [id])
            if !neverPushed { try enqueue(db, .purgeNote, id) }
        }
    }

    public func moveNote(id: String, to notebookId: String) throws {
        try write { db in
            guard let note = try loadNote(db, id) else { throw StoreError.notFound }
            guard note.notebookId != notebookId else { return }
            try requireWritable(db, notebookId: note.notebookId)
            try requireWritable(db, notebookId: notebookId)
            try db.run("UPDATE notes SET notebook_id = ?, dirty = 1 WHERE id = ?", [notebookId, id])
            if try hasPending(db, id, kinds: [.createNote], includeInFlight: false) {
                return  // the queued create will use the new notebook
            }
            try enqueue(db, .moveNote, id, OpPayload(notebookId: notebookId))
        }
    }

    /// Records a new attachment for a note (bytes already in the `AttachmentCache`) and queues the
    /// upload. Insert the doc node referencing it *after* this, so the update that carries the
    /// reference lands behind the upload in the outbox.
    public func addAttachment(_ attachment: Attachment, toNote noteId: String) throws {
        try write { db in
            guard var note = try loadNote(db, noteId) else { throw StoreError.notFound }
            try requireWritable(db, notebookId: note.notebookId)
            note.attachments[attachment.id] = attachment
            note.dirty = true
            try writeNote(db, note)
            try recordCachedAttachment(attachment, noteId: noteId, uploaded: false)
            try enqueue(db, .uploadAttachment, noteId, OpPayload(attachment: attachment))
        }
    }
}
