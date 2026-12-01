# KittenNote API

HTTP API at `https://api.kittennote.{zone}` (zone = `sandbox.nakomis.com` or `nakomis.com`).
Types are in `packages/core/src/types.ts`; this file is the behaviour.

Every route needs `Authorization: Bearer <Cognito ID token>`. The authoriser accepts the web, Apple and MCP
client ids. The caller is `sub`; `email` comes from the ID token (access tokens carry no `email`).

## Conventions

- JSON in and out. Errors are `{ error: <code>, message }` with codes `bad_request` (400), `not_found` (404),
  `forbidden` (403), `conflict` (409), `too_large` (413).
- **Not visible → 404.** Anything the caller has no role on is 404, never 403, so existence never leaks.
  403 is only for "you can see it but your role can't do that" (e.g. a `read` share trying to write).
- Roles: `owner` (everything), `write` (create/edit/trash/restore notes, attachments), `read` (read only).
  Only the owner renames/deletes a notebook or manages its shares. Purging and moving a note *out* of a
  notebook need `write` on the source; moving *in* needs `write` on the destination.
- First call from a new user upserts their `USER#{sub}` profile from the token's `email`, so shares by email can
  find them. A share to an email with no profile yet answers 404 `unknown_user` — they must sign in once.

## Routes

| Method | Path | Body → Response | Notes |
|---|---|---|---|
| GET | `/me` | → `User` | |
| GET | `/notebooks` | → `{ items: Notebook[] }` | Owned and shared, with `role` and `noteCount` |
| POST | `/notebooks` | `CreateNotebookRequest` → `Notebook` (201) | |
| PATCH | `/notebooks/{id}` | `UpdateNotebookRequest` → `Notebook` | owner |
| DELETE | `/notebooks/{id}` | → 204 | owner; notebook must have no live notes (else 409) — trash them first |
| GET | `/notebooks/{id}/notes` | → `{ items: NoteSummary[] }` | Live notes, newest `updatedAt` first. `?tag=` filters |
| POST | `/notebooks/{id}/notes` | `CreateNoteRequest` → `Note` (201) | write. Idempotent on client-supplied `id` (same id again → 200 with the existing note) |
| GET | `/notes/{id}` | → `Note` | |
| PUT | `/notes/{id}` | `UpdateNoteRequest` → `UpdateNoteResponse` | write. Stale `baseVersion` → original untouched, edit saved as `conflictCopy` titled `<title> (conflict copy)` in the same notebook |
| DELETE | `/notes/{id}` | → `Note` | write. Moves to trash (sets `trashedAt`) |
| POST | `/notes/{id}/restore` | → `Note` | write |
| DELETE | `/notes/{id}?purge=true` | → 204 | write. Only from trash. Leaves a tombstone for sync |
| POST | `/notes/{id}/move` | `MoveNoteRequest` → `Note` | Keeps the note id. Old notebook gets a tombstone |
| GET | `/trash` | → `{ items: NoteSummary[] }` | Trashed notes across notebooks the caller can write |
| GET | `/tags` | → `{ items: TagCount[] }` | Tag names across visible live notes |
| POST | `/tags/rename` | `{ from, to }` → `{ updated: number }` | Renames on every note the caller can write |
| POST | `/notes/{id}/attachments/upload-url` | `UploadUrlRequest` → `UploadUrlResponse` | write. Max 100 MB |
| POST | `/notes/{id}/attachments` | `ConfirmAttachmentRequest` → `Note` | write. HEADs the object; 400 if it isn't there. Bumps version and seq |
| GET | `/notes/{id}/attachments/{sha256}` | → `AttachmentUrlResponse` | Only for ids in the note's `attachments` map |
| GET | `/notebooks/{id}/shares` | → `{ items: Share[] }` | owner |
| PUT | `/notebooks/{id}/shares` | `PutShareRequest` → `Share` | owner. Creates or changes role. Can't share with yourself |
| DELETE | `/notebooks/{id}/shares/{userId}` | → 204 | owner, or the grantee leaving |
| GET | `/search?q=&notebookId=&tag=&limit=` | → `{ items: SearchResult[] }` | Case-insensitive; all terms must match (title, plainText, tags). Title hits rank higher. Default limit 50 |
| GET | `/sync?cursor=&limit=` | → `SyncResponse` | See below |

## Attachments

Content-addressed: the object key is `attachments/{sha256}` in the attachments bucket, shared across users, so
the same photo stored twice costs one object. The presigned PUT carries `ChecksumSHA256`, so S3 itself rejects
bytes that don't match the claimed hash — nobody can overwrite an object with different content.

Access is via notes: you can fetch attachment X only through a note you can see whose `attachments` map holds X.
The doc is never validated against the map: a doc may reference `kn-attachment:` ids that are not confirmed yet
(the ENEX importers create the note with its final doc, then upload and confirm each attachment). Until an id
is confirmed, GET for it answers 404.

Confirming is a normal write: it bumps the note's `version` and `seq` and returns the updated `Note`, so use
its `version` as the next `baseVersion`.

Flow: hash locally → `upload-url` → (if `!exists`) PUT with the returned headers → `POST attachments` to confirm
→ save the doc referencing `kn-attachment:{sha256}` (or, for imports, the doc first and the confirms after).

## Sync

The cursor is base64url JSON `{ [notebookId]: seq }`. The server:

1. Lists the caller's notebooks (owned + shared).
2. For each, queries changes with `seq > cursor[notebookId] ?? 0` (notes, including trashed notes and tombstones).
3. Returns all current notebooks (so a client drops any it no longer sees — revoked share or deleted),
   the changed notes, oldest seq first, at most `limit` (default 500), and the advanced cursor. `hasMore` is true
   if any notebook was cut short.

Seqs are allocated just before their row is written, so a later seq can briefly be visible before an earlier
one. When a notebook's feed has a gap followed by a row written in the last 30 seconds, the server stops that
notebook at the gap: the rows after it are withheld and its cursor stays put, so the late write isn't skipped.
That is not a page boundary — `hasMore` stays false and the next ordinary sync picks them up. Gaps left by
overwritten rows, or older than 30 seconds, are skipped. Details: `docs/data-model.md` § Sync gaps.

A newly shared notebook is absent from the cursor, so it syncs from 0 — the grantee gets everything.

Push is just the normal write routes with `baseVersion`. Clients create notes with their own ULIDs so a retried
create is idempotent.
