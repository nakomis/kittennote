import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { type Doc, isId, type Note, newId, type UpdateNoteResponse } from '@kittennote/core/model';
import {
  type Caller,
  requireRole,
  resolveNote,
  resolveNotebook,
  visibleNotebooks,
} from '../shared/access';
import {
  buildUpdate,
  ddb,
  GSI1,
  keys,
  lineage,
  nextSeq,
  nowIso,
  padSeq,
  TABLE,
} from '../shared/db';
import { badRequest, conflict, isConditionFailure, notFound } from '../shared/errors';
import { type ApiRequest, type ApiResponse, created, noContent, ok } from '../shared/http';
import {
  byUpdatedDesc,
  isLive,
  loadDoc,
  type NoteItem,
  querySummaries,
  storeDoc,
  thumbnailOf,
  toNote,
  toSummary,
} from '../shared/notes';
import * as v from '../shared/validate';

/** GET /notebooks/{id}/notes — live notes, newest first; `?tag=` filters (case-insensitive). */
export async function listNotes(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id);
  const items = await querySummaries(access.notebookId);
  const tag = req.query.tag?.toLowerCase();
  const notes = items
    .filter(isLive)
    .filter((n) => !tag || (n.tags ?? []).some((t) => t.toLowerCase() === tag))
    .map(toSummary)
    .sort(byUpdatedDesc);
  return ok({ items: notes });
}

/** GET /trash — trashed notes across every notebook the caller can write. */
export async function listTrash(req: ApiRequest): Promise<ApiResponse> {
  const notebooks = await visibleNotebooks(req.caller, 'write');
  const perNotebook = await Promise.all(notebooks.map((nb) => querySummaries(nb.notebookId)));
  const items = perNotebook
    .flat()
    .filter((n) => n.trashedAt && !n.deleted)
    .map(toSummary)
    .sort(byUpdatedDesc);
  return ok({ items });
}

/** Writes a brand-new note row (version 1) and returns it. */
async function putNewNote(params: {
  id: string;
  notebookId: string;
  title: string;
  doc: Doc;
  tags: string[];
  sourceUrl?: string;
  attachments?: NoteItem['attachments'];
  createdAt: string;
  updatedAt: string;
}): Promise<NoteItem> {
  // Store the body before allocating the seq, to keep the allocate→write window short.
  const body = await storeDoc(params.id, 1, params.doc);
  const seq = await nextSeq(params.notebookId);
  const attachments = params.attachments ?? {};
  const item: NoteItem = {
    ...keys.note(params.notebookId, params.id),
    gsi1pk: `NOTE#${params.id}`,
    gsi1sk: 'NOTE',
    gsi2pk: `NB#${params.notebookId}`,
    gsi2sk: padSeq(seq),
    id: params.id,
    notebookId: params.notebookId,
    title: params.title,
    ...body,
    tags: params.tags,
    attachments,
    version: 1,
    seq,
    createdAt: params.createdAt,
    updatedAt: params.updatedAt,
    sourceUrl: params.sourceUrl,
    thumbnailId: thumbnailOf(params.doc, attachments),
    writtenAt: nowIso(),
  };
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: item,
      // A tombstone (purged or moved away) may be overwritten; a live row may not.
      ConditionExpression: 'attribute_not_exists(#pk) OR #deleted = :true',
      ExpressionAttributeNames: { '#pk': 'pk', '#deleted': 'deleted' },
      ExpressionAttributeValues: { ':true': true },
    }),
  );
  return item;
}

/** Whether a note row with this id exists anywhere (live or trashed). */
async function noteIdTaken(id: string): Promise<boolean> {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: GSI1,
      KeyConditionExpression: '#gsi1pk = :pk AND #gsi1sk = :sk',
      ExpressionAttributeNames: { '#gsi1pk': 'gsi1pk', '#gsi1sk': 'gsi1sk' },
      ExpressionAttributeValues: { ':pk': `NOTE#${id}`, ':sk': 'NOTE' },
      Limit: 1,
    }),
  );
  return (res.Items?.length ?? 0) > 0;
}

/** For an idempotent retry: the existing note if the caller can see it, else 409. */
async function existingNote(caller: Caller, id: string): Promise<ApiResponse> {
  try {
    const { note } = await resolveNote(caller, id);
    return ok(await toNote(note));
  } catch {
    throw conflict('A note with this id already exists');
  }
}

/**
 * POST /notebooks/{id}/notes — write. Idempotent on a client-supplied id: the same id again
 * answers 200 with the existing note.
 */
export async function createNote(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id, 'write');
  const body = v.asObject(req.body);
  if (body.id !== undefined && !isId(body.id)) throw badRequest('id must be a ULID');
  const title = v.title(body, true);
  const doc = v.doc(body.doc);
  const tags = body.tags === undefined ? [] : v.tags(body.tags);
  const sourceUrl = body.sourceUrl === undefined ? undefined : v.sourceUrl(body.sourceUrl);
  const now = new Date().toISOString();
  const createdAt = body.createdAt === undefined ? now : v.timestamp(body.createdAt, 'createdAt');
  const updatedAt =
    body.updatedAt === undefined
      ? body.createdAt === undefined
        ? now
        : createdAt
      : v.timestamp(body.updatedAt, 'updatedAt');

  const id = (body.id as string | undefined) ?? newId();
  if (body.id !== undefined && (await noteIdTaken(id))) return existingNote(req.caller, id);

  try {
    const item = await putNewNote({
      id,
      notebookId: access.notebookId,
      title,
      doc,
      tags,
      sourceUrl,
      createdAt,
      updatedAt,
    });
    return created(await toNote(item));
  } catch (err) {
    // Lost a race with a retry of the same create.
    if (isConditionFailure(err)) return existingNote(req.caller, id);
    throw err;
  }
}

/** GET /notes/{id} */
export async function getNote(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id);
  return ok(await toNote(note));
}

async function reread(note: NoteItem): Promise<NoteItem | undefined> {
  const res = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: keys.note(note.notebookId, note.id),
      ConsistentRead: true,
    }),
  );
  return res.Item as NoteItem | undefined;
}

/**
 * PUT /notes/{id} — write. Conditional on `version = baseVersion`; when stale (or when the
 * condition fails under a race) the original is left alone and the caller's edit is saved as a
 * new "(conflict copy)" note in the same notebook.
 */
export async function updateNote(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id, 'write');
  const body = v.asObject(req.body);
  const baseVersion = v.positiveInt(body.baseVersion, 'baseVersion');
  const title = v.title(body, false);
  const doc = body.doc === undefined ? undefined : v.doc(body.doc);
  const tags = body.tags === undefined ? undefined : v.tags(body.tags);
  const sourceUrl =
    body.sourceUrl === undefined || body.sourceUrl === null
      ? body.sourceUrl
      : v.sourceUrl(body.sourceUrl);

  if (note.version === baseVersion) {
    const version = note.version + 1;
    // Store the body before allocating the seq, to keep the allocate→write window short.
    const stored = doc ? await storeDoc(note.id, version, doc) : undefined;
    const seq = await nextSeq(note.notebookId);
    const set: Record<string, unknown> = {
      title,
      tags,
      version,
      seq,
      gsi2sk: padSeq(seq),
      updatedAt: nowIso(),
      writtenAt: nowIso(),
      supersedes: lineage(note),
    };
    const remove: string[] = [];
    if (doc && stored) {
      set.plainText = stored.plainText;
      set.doc = stored.doc;
      set.docKey = stored.docKey;
      remove.push(stored.doc ? 'docKey' : 'doc');
      const thumb = thumbnailOf(doc, note.attachments ?? {});
      if (thumb) set.thumbnailId = thumb;
      else remove.push('thumbnailId');
    }
    if (sourceUrl === null) remove.push('sourceUrl');
    else set.sourceUrl = sourceUrl;

    const update = buildUpdate(set, remove);
    try {
      const res = await ddb.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: keys.note(note.notebookId, note.id),
          ...update,
          ConditionExpression: '#version = :baseVersion AND attribute_not_exists(#deleted)',
          ExpressionAttributeNames: {
            ...update.ExpressionAttributeNames,
            '#version': 'version',
            '#deleted': 'deleted',
          },
          ExpressionAttributeValues: {
            ...update.ExpressionAttributeValues,
            ':baseVersion': baseVersion,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      const response: UpdateNoteResponse = { note: await toNote(res.Attributes as NoteItem) };
      return ok(response);
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
    }
  }

  // Stale: keep both.
  const current = (await reread(note)) ?? note;
  if (current.deleted) throw notFound('Note not found');
  const copyTitle = `${title ?? current.title} (conflict copy)`.slice(0, v.MAX_TITLE);
  const now = new Date().toISOString();
  const copy = await putNewNote({
    id: newId(),
    notebookId: current.notebookId,
    title: copyTitle,
    doc: doc ?? (await loadDoc(current)),
    tags: tags ?? current.tags ?? [],
    sourceUrl: sourceUrl === null ? undefined : (sourceUrl ?? current.sourceUrl),
    // The copy may reference the same attachments, so it needs them in its own map.
    attachments: current.attachments ?? {},
    createdAt: now,
    updatedAt: now,
  });
  const response: UpdateNoteResponse = {
    note: await toNote(current),
    conflictCopy: await toNote(copy),
  };
  return ok(response);
}

/** Applies a non-content change (trash/restore) with a version bump and a new seq. */
async function bumpNote(
  note: NoteItem,
  set: Record<string, unknown>,
  remove: string[] = [],
): Promise<Note> {
  const seq = await nextSeq(note.notebookId);
  const update = buildUpdate(
    {
      ...set,
      version: note.version + 1,
      seq,
      gsi2sk: padSeq(seq),
      writtenAt: nowIso(),
      supersedes: lineage(note),
    },
    remove,
  );
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: keys.note(note.notebookId, note.id),
        ...update,
        ConditionExpression: '#version = :expected AND attribute_not_exists(#deleted)',
        ExpressionAttributeNames: {
          ...update.ExpressionAttributeNames,
          '#version': 'version',
          '#deleted': 'deleted',
        },
        ExpressionAttributeValues: {
          ...update.ExpressionAttributeValues,
          ':expected': note.version,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return toNote(res.Attributes as NoteItem);
  } catch (err) {
    if (isConditionFailure(err)) throw conflict('The note changed meanwhile — fetch it and retry');
    throw err;
  }
}

/**
 * DELETE /notes/{id} — write. Moves the note to the trash; with `?purge=true` deletes a trashed
 * note for good, leaving a tombstone for sync.
 */
export async function deleteNote(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id, 'write');
  if (req.query.purge === 'true') {
    if (!note.trashedAt) throw conflict('Only notes in the trash can be purged');
    const seq = await nextSeq(note.notebookId);
    const now = new Date().toISOString();
    try {
      await ddb.send(
        new PutCommand({
          TableName: TABLE,
          Item: tombstone(note, note.notebookId, seq, now),
          ConditionExpression: 'attribute_exists(#trashedAt)',
          ExpressionAttributeNames: { '#trashedAt': 'trashedAt' },
        }),
      );
    } catch (err) {
      if (isConditionFailure(err)) throw conflict('Only notes in the trash can be purged');
      throw err;
    }
    return noContent();
  }
  if (note.trashedAt) return ok(await toNote(note));
  return ok(await bumpNote(note, { trashedAt: new Date().toISOString() }));
}

/** POST /notes/{id}/restore — write. */
export async function restoreNote(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id, 'write');
  if (!note.trashedAt) return ok(await toNote(note));
  return ok(await bumpNote(note, {}, ['trashedAt']));
}

/** A sync tombstone replacing a note row: no gsi1 keys, so the id no longer resolves. */
function tombstone(note: NoteItem, notebookId: string, seq: number, now: string): NoteItem {
  return {
    ...keys.note(notebookId, note.id),
    gsi2pk: `NB#${notebookId}`,
    gsi2sk: padSeq(seq),
    id: note.id,
    notebookId,
    title: '',
    plainText: '',
    tags: [],
    attachments: {},
    version: note.version + 1,
    seq,
    createdAt: note.createdAt,
    updatedAt: now,
    deleted: true,
    writtenAt: nowIso(),
    // Only meaningful at the same key: the tombstone replaces `note` in `note`'s notebook.
    supersedes: notebookId === note.notebookId ? lineage(note) : undefined,
  };
}

/**
 * POST /notes/{id}/move — write on the source and on the destination. Keeps the note id; the old
 * notebook gets a tombstone. Both writes in one transaction.
 */
export async function moveNote(req: ApiRequest): Promise<ApiResponse> {
  const { note } = await resolveNote(req.caller, req.params.id, 'write');
  const body = v.asObject(req.body);
  if (typeof body.notebookId !== 'string') throw badRequest('notebookId is required');
  const dest = await resolveNotebook(req.caller, body.notebookId);
  requireRole(dest, 'write');
  if (dest.notebookId === note.notebookId) return ok(await toNote(note));

  const srcSeq = await nextSeq(note.notebookId);
  const dstSeq = await nextSeq(dest.notebookId);
  const now = new Date().toISOString();
  const moved: NoteItem = {
    ...note,
    ...keys.note(dest.notebookId, note.id),
    gsi1pk: `NOTE#${note.id}`,
    gsi1sk: 'NOTE',
    gsi2pk: `NB#${dest.notebookId}`,
    gsi2sk: padSeq(dstSeq),
    notebookId: dest.notebookId,
    version: note.version + 1,
    seq: dstSeq,
    writtenAt: nowIso(),
    // The source row's lineage names seqs in the *source* notebook's feed; it doesn't travel.
    supersedes: undefined,
  };
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: moved,
              // Moving back into a notebook overwrites the tombstone the earlier move left there.
              ConditionExpression: 'attribute_not_exists(#pk) OR #deleted = :true',
              ExpressionAttributeNames: { '#pk': 'pk', '#deleted': 'deleted' },
              ExpressionAttributeValues: { ':true': true },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: tombstone(note, note.notebookId, srcSeq, now),
              ConditionExpression: '#version = :expected AND attribute_not_exists(#deleted)',
              ExpressionAttributeNames: { '#version': 'version', '#deleted': 'deleted' },
              ExpressionAttributeValues: { ':expected': note.version },
            },
          },
        ],
      }),
    );
  } catch (err) {
    if (isConditionFailure(err)) throw conflict('The note changed meanwhile — fetch it and retry');
    throw err;
  }
  return ok(await toNote(moved));
}
