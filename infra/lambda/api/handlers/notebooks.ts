import { TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { type Notebook, newId } from '@kittennote/core/model';
import {
  type MetaItem,
  type NotebookAccess,
  resolveNotebook,
  visibleNotebooks,
} from '../shared/access';
import {
  batchDelete,
  ddb,
  keys,
  lineage,
  nextSeq,
  nowIso,
  padSeq,
  queryAll,
  TABLE,
} from '../shared/db';
import { conflict } from '../shared/errors';
import { type ApiRequest, type ApiResponse, created, noContent, ok } from '../shared/http';
import { isLive, type NoteItem } from '../shared/notes';
import { asObject, notebookName } from '../shared/validate';

export function toNotebook(access: NotebookAccess, noteCount?: number): Notebook {
  const { meta, role } = access;
  const notebook: Notebook = {
    id: meta.id,
    name: meta.name,
    ownerId: meta.ownerId,
    role,
    seq: meta.seq ?? 0,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
  if (meta.deleted) notebook.deleted = true;
  if (noteCount !== undefined) notebook.noteCount = noteCount;
  return notebook;
}

/** Every note row in a notebook (live, trashed and tombstones), minimal attributes. */
async function noteStates(
  notebookId: string,
): Promise<Pick<NoteItem, 'sk' | 'trashedAt' | 'deleted'>[]> {
  return queryAll({
    KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
    ProjectionExpression: '#sk, #trashedAt, #deleted',
    ExpressionAttributeNames: {
      '#pk': 'pk',
      '#sk': 'sk',
      '#trashedAt': 'trashedAt',
      '#deleted': 'deleted',
    },
    ExpressionAttributeValues: { ':pk': `NB#${notebookId}`, ':prefix': 'NOTE#' },
  });
}

/** GET /notebooks */
export async function listNotebooks(req: ApiRequest): Promise<ApiResponse> {
  const notebooks = await visibleNotebooks(req.caller);
  const items = await Promise.all(
    notebooks.map(async (access) => {
      const notes = await noteStates(access.notebookId);
      return toNotebook(access, notes.filter(isLive).length);
    }),
  );
  return ok({ items });
}

/** POST /notebooks — META and the owner's NBACCESS row in one transaction. */
export async function createNotebook(req: ApiRequest): Promise<ApiResponse> {
  const name = notebookName(asObject(req.body));
  const id = newId();
  const now = new Date().toISOString();
  const meta: MetaItem & { gsi2pk: string; gsi2sk: string } = {
    ...keys.meta(id),
    gsi2pk: `NB#${id}`,
    gsi2sk: padSeq(0),
    id,
    name,
    ownerId: req.caller.userId,
    seq: 0,
    createdAt: now,
    updatedAt: now,
    writtenAt: now,
  };
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: meta,
            ConditionExpression: 'attribute_not_exists(#pk)',
            ExpressionAttributeNames: { '#pk': 'pk' },
          },
        },
        {
          Put: {
            TableName: TABLE,
            Item: { ...keys.access(req.caller.userId, id), role: 'owner', createdAt: now },
          },
        },
      ],
    }),
  );
  return created(toNotebook({ notebookId: id, role: 'owner', meta }, 0));
}

/** PATCH /notebooks/{id} — owner only. */
export async function renameNotebook(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id, 'owner');
  const name = notebookName(asObject(req.body));
  const seq = await nextSeq(access.notebookId);
  const res = await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: keys.meta(access.notebookId),
      UpdateExpression:
        'SET #name = :name, #updatedAt = :now, #gsi2sk = :gsi2sk, #writtenAt = :now, #supersedes = :supersedes',
      ConditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#deleted)',
      ExpressionAttributeNames: {
        '#name': 'name',
        '#updatedAt': 'updatedAt',
        '#gsi2sk': 'gsi2sk',
        '#writtenAt': 'writtenAt',
        '#supersedes': 'supersedes',
        '#pk': 'pk',
        '#deleted': 'deleted',
      },
      ExpressionAttributeValues: {
        ':name': name,
        ':now': nowIso(),
        ':gsi2sk': padSeq(seq),
        // META's own position in the feed is its gsi2sk (its `seq` attribute is the counter).
        ':supersedes':
          lineage({ seq: Number(access.meta.gsi2sk ?? 0), supersedes: access.meta.supersedes }) ??
          [],
      },
      ReturnValues: 'ALL_NEW',
    }),
  );
  return ok(toNotebook({ ...access, meta: res.Attributes as MetaItem }));
}

/**
 * DELETE /notebooks/{id} — owner only, and only once it holds no live notes. Its trashed notes
 * and tombstones go with it, as do every share and access row. META stays as a `deleted` marker
 * so nothing can be written into the notebook afterwards (nextSeq refuses).
 */
export async function deleteNotebook(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id, 'owner');
  const notebookId = access.notebookId;
  const notes = await noteStates(notebookId);
  if (notes.some(isLive)) throw conflict('Notebook still has notes — move or trash them first');

  const seq = await nextSeq(notebookId);
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: keys.meta(notebookId),
      UpdateExpression:
        'SET #deleted = :true, #updatedAt = :now, #gsi2sk = :gsi2sk, #writtenAt = :now',
      ExpressionAttributeNames: {
        '#deleted': 'deleted',
        '#updatedAt': 'updatedAt',
        '#gsi2sk': 'gsi2sk',
        '#writtenAt': 'writtenAt',
      },
      ExpressionAttributeValues: {
        ':true': true,
        ':now': nowIso(),
        ':gsi2sk': padSeq(seq),
      },
    }),
  );

  const shares = await queryAll<{ sk: string }>({
    KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
    ProjectionExpression: '#sk',
    ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
    ExpressionAttributeValues: { ':pk': `NB#${notebookId}`, ':prefix': 'SHARE#' },
  });
  const grantees = shares.map((s) => s.sk.slice('SHARE#'.length));
  await batchDelete([
    keys.access(access.meta.ownerId, notebookId),
    ...grantees.flatMap((sub) => [keys.share(notebookId, sub), keys.access(sub, notebookId)]),
    ...notes.map((n) => ({ pk: `NB#${notebookId}`, sk: n.sk })),
  ]);
  return noContent();
}
