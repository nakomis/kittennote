import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { TagCount } from '@kittennote/core/model';
import { visibleNotebooks } from '../shared/access';
import { ddb, keys, lineage, nextSeq, nowIso, padSeq, TABLE } from '../shared/db';
import { badRequest, isConditionFailure } from '../shared/errors';
import { type ApiRequest, type ApiResponse, ok } from '../shared/http';
import { isLive, querySummaries } from '../shared/notes';
import * as v from '../shared/validate';

/** GET /tags — tag names (with counts) across the caller's visible live notes. */
export async function listTags(req: ApiRequest): Promise<ApiResponse> {
  const notebooks = await visibleNotebooks(req.caller);
  const perNotebook = await Promise.all(notebooks.map((nb) => querySummaries(nb.notebookId)));
  // Tags group case-insensitively; the first spelling seen names the group.
  const counts = new Map<string, TagCount>();
  for (const note of perNotebook.flat().filter(isLive)) {
    for (const tag of note.tags ?? []) {
      const key = tag.toLowerCase();
      const entry = counts.get(key) ?? { name: tag, count: 0 };
      entry.count++;
      counts.set(key, entry);
    }
  }
  const items = [...counts.values()].sort((a, b) => a.name.localeCompare(b.name));
  return ok({ items });
}

/**
 * POST /tags/rename `{ from, to }` — renames the tag (case-insensitively) on every note the caller
 * can write, live or trashed. Each note is a normal versioned write; a note that changes
 * concurrently is skipped rather than clobbered.
 */
export async function renameTag(req: ApiRequest): Promise<ApiResponse> {
  const body = v.asObject(req.body);
  const from = v.requiredString(body, 'from', 100).trim();
  const to = v.requiredString(body, 'to', 100).trim();
  if (!from || !to) throw badRequest('from and to must be non-empty');
  const fromKey = from.toLowerCase();

  const notebooks = await visibleNotebooks(req.caller, 'write');
  let updated = 0;
  for (const nb of notebooks) {
    const notes = await querySummaries(nb.notebookId);
    for (const note of notes) {
      if (note.deleted || !(note.tags ?? []).some((t) => t.toLowerCase() === fromKey)) continue;
      const tags = v.tags(note.tags.map((t) => (t.toLowerCase() === fromKey ? to : t)));
      const seq = await nextSeq(nb.notebookId);
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: keys.note(nb.notebookId, note.id),
            UpdateExpression:
              'SET #tags = :tags, #version = :next, #seq = :seq, #gsi2sk = :gsi2sk, #updatedAt = :now, #writtenAt = :now, #supersedes = :supersedes',
            ConditionExpression: '#version = :expected AND attribute_not_exists(#deleted)',
            ExpressionAttributeNames: {
              '#tags': 'tags',
              '#version': 'version',
              '#seq': 'seq',
              '#gsi2sk': 'gsi2sk',
              '#updatedAt': 'updatedAt',
              '#writtenAt': 'writtenAt',
              '#supersedes': 'supersedes',
              '#deleted': 'deleted',
            },
            ExpressionAttributeValues: {
              ':tags': tags,
              ':next': note.version + 1,
              ':expected': note.version,
              ':seq': seq,
              ':gsi2sk': padSeq(seq),
              ':now': nowIso(),
              ':supersedes': lineage(note) ?? [],
            },
          }),
        );
        updated++;
      } catch (err) {
        if (!isConditionFailure(err)) throw err;
      }
    }
  }
  return ok({ updated });
}
