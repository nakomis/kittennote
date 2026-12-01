import Foundation

/// Applying server state: the pull side of sync, and adopting responses to pushed ops.
extension LocalStore {
    /// Applies one `GET /sync` page and stores the new cursor, atomically.
    public func applySyncPage(_ page: SyncResponse) throws {
        try write { db in
            try applyNotebooks(db, page.notebooks)
            for note in page.notes { try applyServerNote(db, note) }
            try db.run(
                "INSERT INTO sync_state(key, value) VALUES ('cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [page.cursor])
            try db.run(
                "INSERT INTO sync_state(key, value) VALUES ('lastSyncedAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [ISODate.now()])
        }
    }

    /// The server's list is authoritative: upsert what's there, drop any notebook it no longer
    /// returns (deleted, or a share revoked) together with its notes and their queued ops. Notebooks
    /// still waiting for their create to be pushed are kept.
    func applyNotebooks(_ db: SQLiteConnection, _ notebooks: [Notebook]) throws {
        let live = notebooks.filter { $0.deleted != true }
        for nb in live { try upsertNotebook(db, nb) }
        let keep = Set(live.map(\.id))
        let existing = try db.query("SELECT id FROM notebooks WHERE pending_create = 0").compactMap { $0.string("id") }
        for id in existing where !keep.contains(id) {
            try db.run(
                "DELETE FROM pending_ops WHERE entity_id = ? OR entity_id IN (SELECT id FROM notes WHERE notebook_id = ?)",
                [id, id])
            try db.run("DELETE FROM notes WHERE notebook_id = ?", [id])
            try db.run("DELETE FROM notebooks WHERE id = ?", [id])
        }
    }

    /// One changed note from the server.
    ///
    /// - A tombstone deletes the local copy — but only if the local copy is still in the tombstone's
    ///   notebook. A move leaves a tombstone in the old notebook *and* the live note in the new one,
    ///   in no guaranteed order, so a tombstone must never delete a note that has already moved on.
    /// - A locally dirty note is left alone: our queued update still carries the old `baseVersion`,
    ///   so the push makes the server keep both versions as a conflict copy rather than us silently
    ///   discarding either edit.
    func applyServerNote(_ db: SQLiteConnection, _ note: Note) throws {
        let local = try loadNote(db, note.id)
        if note.isTombstone {
            guard let local, local.notebookId == note.notebookId else { return }
            try dropOps(db, entityId: note.id)
            try db.run("DELETE FROM notes WHERE id = ?", [note.id])
            return
        }
        if let local, local.dirty { return }
        if let local, local.version > note.version { return }  // a stale page; we already have newer
        try writeNote(db, Self.local(from: note))
    }

    /// Adopts the server's copy after a successful push. When more ops for the note are still queued
    /// (the user kept typing while this one was in flight), keep the local content and take only the
    /// server's bookkeeping — version, seq, attachments map, timestamps — so the next push carries
    /// the right `baseVersion`.
    public func adoptPushed(_ note: Note, completing op: PendingOp? = nil) throws {
        try write { db in
            if let op { try db.run("DELETE FROM pending_ops WHERE id = ?", [op.id]) }
            let stillPending = try hasPending(db, note.id, kinds: PendingOpKind.allCases)
            if stillPending, var local = try loadNote(db, note.id) {
                local.version = note.version
                local.seq = note.seq
                local.createdAt = note.createdAt
                local.attachments.merge(note.attachments) { _, server in server }
                local.dirty = true
                try writeNote(db, local)
            } else {
                try writeNote(db, Self.local(from: note))
            }
        }
    }

    /// A push hit a stale `baseVersion`: the server kept its version of the original and saved ours as
    /// a new note. Take the server's original, insert the copy, and drop any further queued updates to
    /// the original (their content is the edit now preserved in the copy).
    public func adoptConflict(original: Note, copy: Note, completing op: PendingOp? = nil) throws {
        try write { db in
            if let op { try db.run("DELETE FROM pending_ops WHERE id = ?", [op.id]) }
            try db.run(
                "DELETE FROM pending_ops WHERE entity_id = ? AND kind = ? AND in_flight = 0",
                [original.id, PendingOpKind.updateNote.rawValue])
            try writeNote(db, Self.local(from: original))
            try writeNote(db, Self.local(from: copy))
            try refreshDirty(db, original.id)
        }
    }

    /// Writes a note exactly as the server has it (e.g. after a 403 when we re-fetch).
    public func replaceWithServer(_ note: Note) throws {
        try write { db in
            try dropOps(db, entityId: note.id)
            try writeNote(db, Self.local(from: note))
        }
    }

    public func deleteNoteLocally(id: String) throws {
        try write { db in
            try dropOps(db, entityId: id)
            try db.run("DELETE FROM notes WHERE id = ?", [id])
        }
    }

    /// The server gave a provisionally-named notebook its real id: rewrite every reference.
    public func remapNotebookId(from localId: String, to server: Notebook) throws {
        try write { db in
            if localId != server.id {
                try db.run("DELETE FROM notebooks WHERE id = ?", [server.id])
                try db.run("UPDATE notebooks SET id = ? WHERE id = ?", [server.id, localId])
                try db.run("UPDATE notes SET notebook_id = ? WHERE notebook_id = ?", [server.id, localId])
                try db.run("UPDATE pending_ops SET entity_id = ? WHERE entity_id = ?", [server.id, localId])
                // ULIDs are unique strings, so a textual replace in the JSON payloads is exact.
                try db.run(
                    "UPDATE pending_ops SET payload = replace(payload, ?, ?) WHERE instr(payload, ?) > 0",
                    [localId, server.id, localId])
            }
            try upsertNotebook(db, server)
        }
    }

    public func unhideNotebook(id: String) throws {
        try write { db in try db.run("UPDATE notebooks SET hidden = 0 WHERE id = ?", [id]) }
    }

    public func removeNotebook(id: String) throws {
        try write { db in
            try db.run(
                "DELETE FROM pending_ops WHERE entity_id IN (SELECT id FROM notes WHERE notebook_id = ?)", [id])
            try db.run("DELETE FROM notes WHERE notebook_id = ?", [id])
            try db.run("DELETE FROM notebooks WHERE id = ?", [id])
        }
    }

    public func markAttachmentUploaded(_ sha256: String) throws {
        try write { db in try db.run("UPDATE attachments_cache SET uploaded = 1 WHERE sha256 = ?", [sha256]) }
    }

    /// Attachment ids of this note still waiting to be uploaded.
    public func pendingUploads(noteId: String) -> Set<String> {
        Set(pendingOps().filter { $0.kind == .uploadAttachment && $0.entityId == noteId }.compactMap { $0.payload.attachment?.id })
    }

    public var lastSyncedAt: Date? { syncValue("lastSyncedAt").flatMap(ISODate.parse) }
}
