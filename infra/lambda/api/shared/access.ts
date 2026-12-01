/**
 * THE single place that decides what a caller may do with a notebook (and so with its notes).
 *
 * Rules (docs/api.md):
 * - No role on a notebook → 404, never 403, so existence never leaks. That covers notebooks that
 *   don't exist, deleted ones, malformed ids and other people's.
 * - 403 only once the caller can see the thing but their role is too weak.
 */

import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Role } from '@kittennote/core/model';
import { isId } from '@kittennote/core/model';
import { batchGet, ddb, GSI1, keys, queryAll, TABLE } from './db';
import { forbidden, notFound } from './errors';
import type { NoteItem } from './notes';

export interface Caller {
  userId: string;
  email: string;
}

export interface MetaItem {
  pk: string;
  sk: string;
  id: string;
  name: string;
  ownerId: string;
  seq: number;
  createdAt: string;
  updatedAt: string;
  deleted?: boolean;
  /** META's own position in the change feed (its `seq` is the allocation counter). */
  gsi2sk?: string;
  writtenAt?: string;
  supersedes?: number[];
}

export interface NotebookAccess {
  notebookId: string;
  role: Role;
  meta: MetaItem;
}

const RANK: Record<Role, number> = { read: 1, write: 2, owner: 3 };

export function hasRole(role: Role, need: Role): boolean {
  return RANK[role] >= RANK[need];
}

/** Throws 403 when `access` is weaker than `need`. Only call this on something already visible. */
export function requireRole(access: NotebookAccess, need: Role): void {
  if (!hasRole(access.role, need)) throw forbidden();
}

/** The caller's role on a notebook, or 404. With `need`, also 403 when the role is too weak. */
export async function resolveNotebook(
  caller: Caller,
  notebookId: string,
  need?: Role,
): Promise<NotebookAccess> {
  if (!isId(notebookId)) throw notFound('Notebook not found');
  const [accessRes, metaRes] = await Promise.all([
    ddb.send(new GetCommand({ TableName: TABLE, Key: keys.access(caller.userId, notebookId) })),
    ddb.send(new GetCommand({ TableName: TABLE, Key: keys.meta(notebookId) })),
  ]);
  const role = accessRes.Item?.role as Role | undefined;
  const meta = metaRes.Item as MetaItem | undefined;
  if (!role || !RANK[role] || !meta || meta.deleted) throw notFound('Notebook not found');
  const access: NotebookAccess = { notebookId, role, meta };
  if (need) requireRole(access, need);
  return access;
}

/**
 * Finds a live or trashed note by id and resolves the caller's role on its notebook. Tombstones
 * carry no gsi1 keys, so purged and moved-away notes are simply not found. 404 unless visible;
 * with `need`, 403 when the role is too weak.
 */
export async function resolveNote(
  caller: Caller,
  noteId: string,
  need?: Role,
): Promise<{ access: NotebookAccess; note: NoteItem }> {
  if (!isId(noteId)) throw notFound('Note not found');
  const found = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: GSI1,
      KeyConditionExpression: '#gsi1pk = :pk AND #gsi1sk = :sk',
      ExpressionAttributeNames: {
        '#gsi1pk': 'gsi1pk',
        '#gsi1sk': 'gsi1sk',
        '#notebookId': 'notebookId',
      },
      ExpressionAttributeValues: { ':pk': `NOTE#${noteId}`, ':sk': 'NOTE' },
      ProjectionExpression: '#notebookId',
      Limit: 1,
    }),
  );
  const notebookId = found.Items?.[0]?.notebookId as string | undefined;
  if (!notebookId) throw notFound('Note not found');

  let access: NotebookAccess;
  try {
    access = await resolveNotebook(caller, notebookId);
  } catch {
    throw notFound('Note not found');
  }

  // GSIs are eventually consistent; re-read the item itself strongly.
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: keys.note(notebookId, noteId), ConsistentRead: true }),
  );
  const note = res.Item as NoteItem | undefined;
  if (!note || note.deleted) throw notFound('Note not found');
  if (need) requireRole(access, need);
  return { access, note };
}

/** Every notebook the caller can currently see (owned and shared), with their role on it. */
export async function visibleNotebooks(caller: Caller, need?: Role): Promise<NotebookAccess[]> {
  const rows = await queryAll<{ sk: string; role: Role }>({
    KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
    ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
    ExpressionAttributeValues: { ':pk': `USER#${caller.userId}`, ':prefix': 'NBACCESS#' },
  });
  const roles = new Map<string, Role>();
  for (const row of rows) {
    if (!need || hasRole(row.role, need)) roles.set(row.sk.slice('NBACCESS#'.length), row.role);
  }
  if (roles.size === 0) return [];
  const metas = await batchGet<MetaItem>([...roles.keys()].map((id) => keys.meta(id)));
  return metas
    .filter((meta) => !meta.deleted && roles.has(meta.id))
    .map((meta) => ({ notebookId: meta.id, role: roles.get(meta.id) as Role, meta }))
    .sort(
      (a, b) => a.meta.name.localeCompare(b.meta.name) || a.notebookId.localeCompare(b.notebookId),
    );
}
