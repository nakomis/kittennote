/**
 * The KittenNote wire contract, shared by the API (infra/lambda), the web app,
 * the CLI and the MCP server. The Apple apps mirror these in Swift
 * (apple/KittenNoteShared/Sources/KittenNoteShared/Models.swift) — change both.
 *
 * All timestamps are ISO-8601 UTC strings. All ids are ULIDs except user ids,
 * which are Cognito `sub`s, and attachment ids, which are lowercase hex SHA-256.
 */

import type { Doc } from './doc';

export type Role = 'owner' | 'write' | 'read';
export type ShareRole = Exclude<Role, 'owner'>;

export interface User {
  id: string; // Cognito sub
  email: string;
  displayName?: string;
}

export interface Notebook {
  id: string;
  name: string;
  ownerId: string;
  /** The caller's role on this notebook. */
  role: Role;
  /** Highest change sequence in this notebook (see sync). */
  seq: number;
  createdAt: string;
  updatedAt: string;
  /** Set when the notebook has been deleted (only ever seen in sync). */
  deleted?: boolean;
  /** Number of live (non-trashed) notes. Present on GET /notebooks only. */
  noteCount?: number;
}

export interface Attachment {
  /** Lowercase hex SHA-256 of the bytes; also the S3 object name. */
  id: string;
  mime: string;
  size: number;
  filename?: string;
  width?: number;
  height?: number;
}

export interface NoteSummary {
  id: string;
  notebookId: string;
  title: string;
  /** First ~200 characters of plainText. */
  snippet: string;
  tags: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
  trashedAt?: string;
  sourceUrl?: string;
  /** Id of the first image attachment, for list thumbnails. */
  thumbnailId?: string;
}

export interface Note extends Omit<NoteSummary, 'snippet' | 'thumbnailId'> {
  doc: Doc;
  plainText: string;
  attachments: Record<string, Attachment>;
  seq: number;
  /** Set on a sync tombstone after a purge or move-out; nothing else is meaningful then. */
  deleted?: boolean;
}

export interface Share {
  notebookId: string;
  userId: string;
  email: string;
  role: ShareRole;
  createdAt: string;
}

// ── Requests ──────────────────────────────────────────────────────────────

export interface CreateNotebookRequest {
  name: string;
}

export interface UpdateNotebookRequest {
  name: string;
}

export interface CreateNoteRequest {
  /** Client-generated ULID, so offline clients can create notes idempotently. Optional. */
  id?: string;
  title: string;
  doc: Doc;
  tags?: string[];
  sourceUrl?: string;
  /** For imports: keep the original dates. */
  createdAt?: string;
  updatedAt?: string;
}

export interface UpdateNoteRequest {
  /** The version the client edited from. A mismatch produces a conflict copy. */
  baseVersion: number;
  title?: string;
  doc?: Doc;
  tags?: string[];
  sourceUrl?: string | null;
}

export interface UpdateNoteResponse {
  note: Note;
  /** Present when baseVersion was stale: the caller's edit was saved as this new note instead. */
  conflictCopy?: Note;
}

export interface MoveNoteRequest {
  notebookId: string;
}

export interface UploadUrlRequest {
  /** Lowercase hex SHA-256 of the bytes. */
  sha256: string;
  mime: string;
  size: number;
}

export interface UploadUrlResponse {
  /** Presigned PUT URL. The PUT must send `x-amz-checksum-sha256` (base64) and Content-Type. */
  url: string;
  headers: Record<string, string>;
  /** True when these bytes are already stored; skip the PUT and go straight to confirm. */
  exists: boolean;
}

export interface ConfirmAttachmentRequest {
  sha256: string;
  mime: string;
  filename?: string;
  width?: number;
  height?: number;
}

export interface AttachmentUrlResponse {
  /** Presigned GET URL, valid for 15 minutes. */
  url: string;
}

export interface PutShareRequest {
  email: string;
  role: ShareRole;
}

export interface SearchResult extends NoteSummary {
  /** Text around the first match, with the match wrapped in «». */
  highlight: string;
  score: number;
}

export interface TagCount {
  name: string;
  count: number;
}

export interface SyncResponse {
  /** Every notebook the caller can currently see, with role. Notebooks missing from here are gone. */
  notebooks: Notebook[];
  /** Notes changed since the cursor (including tombstones with deleted: true). */
  notes: Note[];
  /** Pass back on the next call. Opaque. */
  cursor: string;
  /** True when more changes are waiting; call again immediately with the new cursor. */
  hasMore: boolean;
}

export interface ApiError {
  error: string;
  message: string;
}
