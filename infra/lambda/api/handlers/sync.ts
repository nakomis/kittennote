import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { SyncResponse } from '@kittennote/core/model';
import { visibleNotebooks } from '../shared/access';
import { ddb, GSI2, padSeq, TABLE } from '../shared/db';
import { badRequest } from '../shared/errors';
import { type ApiRequest, type ApiResponse, ok } from '../shared/http';
import { type NoteItem, toNote } from '../shared/notes';
import { limitParam } from '../shared/validate';
import { toNotebook } from './notebooks';

export type Cursor = Record<string, number>;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Decodes the opaque cursor (base64url JSON `{ notebookId: seq }`); 400 when malformed. */
export function decodeCursor(raw: string | undefined): Cursor {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('cursor is malformed');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('cursor is malformed');
  }
  const cursor: Cursor = {};
  for (const [id, seq] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
      throw badRequest('cursor is malformed');
    }
    cursor[id] = seq;
  }
  return cursor;
}

/**
 * How long a missing seq may still be "in flight": a writer allocates the seq, then writes the
 * row. The Lambda times out at 29 s, so after 30 s an unwritten seq never will be (it crashed, or
 * its conditional write failed).
 */
export const IN_FLIGHT_MS = 30_000;

/**
 * Whether the feed may move past the seqs in [expected, seq): true unless one of them is
 * unexplained (not known to have been overwritten — see db.lineage) while the row at `seq` was
 * written so recently that the missing write could still land.
 */
function canPass(
  expected: number,
  item: { gsi2sk: string; writtenAt?: string },
  explained: Set<number>,
  now: number,
): boolean {
  const seq = Number(item.gsi2sk);
  if (seq <= expected) return true;
  const writtenAt = item.writtenAt ? Date.parse(item.writtenAt) : 0;
  if (now - writtenAt >= IN_FLIGHT_MS) return true; // any gap before it is permanent
  for (let g = expected; g < seq; g++) if (!explained.has(g)) return false;
  return true;
}

/**
 * GET /sync?cursor=&limit= (docs/api.md § Sync). Returns every notebook the caller can see now
 * (a client drops any that vanish — revoked or deleted), then each notebook's changes after its
 * cursor position, oldest first, up to `limit` notes in all. A notebook missing from the cursor
 * (e.g. newly shared) syncs from 0. The returned cursor holds only the notebooks still visible,
 * and only ever advances to a seq that was actually read.
 *
 * Seqs are allocated before their row is written, so seq N+1 can be visible while N is still in
 * flight. Walking each notebook's feed, an unexplained gap followed by a freshly written row stops
 * that notebook there: the rows after the gap are withheld and the cursor stays before it, so the
 * late write is not skipped. Not a page boundary, so it doesn't set hasMore; the next ordinary
 * sync picks everything up (docs/data-model.md § Sync gaps).
 */
export async function sync(req: ApiRequest): Promise<ApiResponse> {
  const cursorIn = decodeCursor(req.query.cursor);
  const limit = limitParam(req.query.limit, 500, 1000);
  const notebooks = await visibleNotebooks(req.caller);

  const cursorOut: Cursor = {};
  const changed: NoteItem[] = [];
  let remaining = limit;
  let hasMore = false;

  for (const nb of notebooks) {
    const from = cursorIn[nb.notebookId] ?? 0;
    cursorOut[nb.notebookId] = from;
    if (remaining <= 0) {
      if ((nb.meta.seq ?? 0) > from) hasMore = true;
      continue;
    }
    let last = from;
    let stopped = false;
    const explained = new Set<number>();
    const now = Date.now();
    let startKey: Record<string, unknown> | undefined;
    do {
      const res = await ddb.send(
        new QueryCommand({
          TableName: TABLE,
          IndexName: GSI2,
          KeyConditionExpression: '#gsi2pk = :pk AND #gsi2sk > :from',
          ExpressionAttributeNames: { '#gsi2pk': 'gsi2pk', '#gsi2sk': 'gsi2sk' },
          ExpressionAttributeValues: { ':pk': `NB#${nb.notebookId}`, ':from': padSeq(from) },
          ScanIndexForward: true,
          Limit: remaining,
          ExclusiveStartKey: startKey,
        }),
      );
      const items = (res.Items ?? []) as (NoteItem & { gsi2sk: string })[];
      for (const item of items) for (const s of item.supersedes ?? []) explained.add(s);
      for (const item of items) {
        if (!canPass(last + 1, item, explained, now)) {
          stopped = true;
          break;
        }
        last = Number(item.gsi2sk);
        // The notebook's own META row is in its feed too; notebooks travel separately.
        if (typeof item.sk === 'string' && item.sk.startsWith('NOTE#')) {
          changed.push(item);
          remaining--;
        }
      }
      startKey = res.LastEvaluatedKey;
    } while (startKey && remaining > 0 && !stopped);
    if (startKey && !stopped) hasMore = true;
    cursorOut[nb.notebookId] = last;
  }

  const response: SyncResponse = {
    notebooks: notebooks.map((nb) => toNotebook(nb)),
    notes: await Promise.all(changed.map(toNote)),
    cursor: encodeCursor(cursorOut),
    hasMore,
  };
  return ok(response);
}
