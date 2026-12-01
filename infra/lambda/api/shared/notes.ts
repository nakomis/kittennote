/**
 * Note rows ↔ wire types, and where a note's body lives (inline, or in S3 when it is large).
 */
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  type Attachment,
  attachmentIdsOf,
  type Doc,
  emptyDoc,
  type Note,
  type NoteSummary,
  plainTextOf,
  snippetOf,
} from '@kittennote/core/model';
import { BUCKET, queryAll, s3 } from './db';

export interface NoteItem {
  pk: string;
  sk: string;
  gsi1pk?: string;
  gsi1sk?: string;
  gsi2pk: string;
  gsi2sk: string;
  id: string;
  notebookId: string;
  title: string;
  /** Doc JSON, absent when docKey is set. */
  doc?: string;
  /** S3 key docs/{noteId}/{version}.json for oversized docs. */
  docKey?: string;
  plainText: string;
  tags: string[];
  attachments: Record<string, Attachment>;
  version: number;
  seq: number;
  createdAt: string;
  updatedAt: string;
  trashedAt?: string;
  sourceUrl?: string;
  /** First image attachment in document order, for list thumbnails. Derived on write. */
  thumbnailId?: string;
  deleted?: boolean;
  /** Server time of the write that set this row's seq. Used by sync's gap check. */
  writtenAt?: string;
  /** Seqs this row overwrote at the same key (capped) — see db.lineage. */
  supersedes?: number[];
}

/** Largest doc the API accepts (serialised JSON). */
export const MAX_DOC_BYTES = 4 * 1024 * 1024;
/** Docs larger than this are stored in S3 rather than inline. */
export const INLINE_DOC_BYTES = 300 * 1024;
/** Inline doc + plainText must also stay comfortably under DynamoDB's 400 KB item limit. */
const INLINE_ITEM_BYTES = 350 * 1024;
/** plainText is truncated to this many bytes. */
export const MAX_PLAIN_TEXT_BYTES = 100 * 1024;

/** Attributes a NoteSummary (and search) needs — everything except the doc. */
export const SUMMARY_FIELDS = [
  'id',
  'notebookId',
  'title',
  'plainText',
  'tags',
  'version',
  'createdAt',
  'updatedAt',
  'trashedAt',
  'sourceUrl',
  'thumbnailId',
  'deleted',
  'seq',
  'supersedes',
] as const;

/** ProjectionExpression + names for SUMMARY_FIELDS. */
export function summaryProjection(): {
  ProjectionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
} {
  const names: Record<string, string> = {};
  for (const f of SUMMARY_FIELDS) names[`#${f}`] = f;
  return {
    ProjectionExpression: SUMMARY_FIELDS.map((f) => `#${f}`).join(', '),
    ExpressionAttributeNames: names,
  };
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
}

export interface StoredBody {
  doc?: string;
  docKey?: string;
  plainText: string;
}

/**
 * Serialises a (validated) doc for storage: inline when small, else written to
 * docs/{noteId}/{version}.json. Callers enforce MAX_DOC_BYTES first (see docBytes).
 */
export async function storeDoc(noteId: string, version: number, doc: Doc): Promise<StoredBody> {
  const json = JSON.stringify(doc);
  const plainText = truncateUtf8(plainTextOf(doc), MAX_PLAIN_TEXT_BYTES);
  const docBytes = Buffer.byteLength(json, 'utf8');
  if (
    docBytes <= INLINE_DOC_BYTES &&
    docBytes + Buffer.byteLength(plainText) <= INLINE_ITEM_BYTES
  ) {
    return { doc: json, plainText };
  }
  const docKey = `docs/${noteId}/${version}.json`;
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: docKey,
      Body: json,
      ContentType: 'application/json',
    }),
  );
  return { docKey, plainText };
}

export async function loadDoc(item: Pick<NoteItem, 'doc' | 'docKey'>): Promise<Doc> {
  if (item.doc) return JSON.parse(item.doc) as Doc;
  if (item.docKey) {
    const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: item.docKey }));
    const body = await res.Body?.transformToString('utf-8');
    return JSON.parse(body ?? '') as Doc;
  }
  return emptyDoc();
}

/** First image attachment the doc references, in document order. */
export function thumbnailOf(doc: Doc, attachments: Record<string, Attachment>): string | undefined {
  return attachmentIdsOf(doc).find((id) => attachments[id]?.mime?.startsWith('image/'));
}

export async function toNote(item: NoteItem): Promise<Note> {
  if (item.deleted) {
    return {
      id: item.id,
      notebookId: item.notebookId,
      title: '',
      doc: emptyDoc(),
      plainText: '',
      tags: [],
      attachments: {},
      version: item.version ?? 0,
      seq: item.seq,
      createdAt: item.createdAt ?? item.updatedAt,
      updatedAt: item.updatedAt,
      deleted: true,
    };
  }
  const note: Note = {
    id: item.id,
    notebookId: item.notebookId,
    title: item.title,
    doc: await loadDoc(item),
    plainText: item.plainText ?? '',
    tags: item.tags ?? [],
    attachments: item.attachments ?? {},
    version: item.version,
    seq: item.seq,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
  if (item.trashedAt) note.trashedAt = item.trashedAt;
  if (item.sourceUrl) note.sourceUrl = item.sourceUrl;
  return note;
}

export function toSummary(item: Partial<NoteItem>): NoteSummary {
  const summary: NoteSummary = {
    id: item.id as string,
    notebookId: item.notebookId as string,
    title: item.title ?? '',
    snippet: snippetOf(item.plainText ?? ''),
    tags: item.tags ?? [],
    version: item.version ?? 1,
    createdAt: item.createdAt as string,
    updatedAt: item.updatedAt as string,
  };
  if (item.trashedAt) summary.trashedAt = item.trashedAt;
  if (item.sourceUrl) summary.sourceUrl = item.sourceUrl;
  if (item.thumbnailId) summary.thumbnailId = item.thumbnailId;
  return summary;
}

export const isLive = (item: Partial<NoteItem>): boolean => !item.deleted && !item.trashedAt;

/** Every note row in a notebook, without the doc (summary fields only). */
export async function querySummaries(notebookId: string): Promise<NoteItem[]> {
  const projection = summaryProjection();
  return queryAll<NoteItem>({
    KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
    ProjectionExpression: projection.ProjectionExpression,
    ExpressionAttributeNames: { ...projection.ExpressionAttributeNames, '#pk': 'pk', '#sk': 'sk' },
    ExpressionAttributeValues: { ':pk': `NB#${notebookId}`, ':prefix': 'NOTE#' },
  });
}

/** Newest updatedAt first. */
export const byUpdatedDesc = (a: { updatedAt: string }, b: { updatedAt: string }): number =>
  b.updatedAt.localeCompare(a.updatedAt);
