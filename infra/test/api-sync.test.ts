import { decodeCursor, encodeCursor } from '../lambda/api/handlers/sync';
import { forgetKnownUsers } from '../lambda/api/shared/users';
import { ALICE, BOB, call, makeNote, makeNotebook, share } from './api-helpers';
import { installFakes } from './fakes';

let fakes: ReturnType<typeof installFakes>;

beforeEach(() => {
  fakes = installFakes();
  forgetKnownUsers();
});

async function sync(who: typeof ALICE, cursor?: string, limit?: number) {
  const query: Record<string, string> = {};
  if (cursor) query.cursor = cursor;
  if (limit) query.limit = String(limit);
  const res = await call(who, 'GET', '/sync', { query });
  expect(res.status).toBe(200);
  return res.body;
}

describe('sync', () => {
  test('cursor round-trips and rejects garbage', () => {
    expect(decodeCursor(encodeCursor({ a: 3 }))).toEqual({ a: 3 });
    expect(decodeCursor(undefined)).toEqual({});
    expect(() => decodeCursor('!!!')).toThrow('malformed');
    expect(() => decodeCursor(Buffer.from('[1]').toString('base64url'))).toThrow('malformed');
    expect(() => decodeCursor(encodeCursor({ a: -1 }))).toThrow('malformed');
  });

  test('a malformed cursor is a 400', async () => {
    const res = await call(ALICE, 'GET', '/sync', { query: { cursor: 'not-json' } });
    expect(res.status).toBe(400);
  });

  test('the cursor advances: a second sync returns only newer changes', async () => {
    const nb = await makeNotebook(ALICE);
    const n1 = await makeNote(ALICE, nb, { title: 'one' });
    const n2 = await makeNote(ALICE, nb, { title: 'two' });

    const first = await sync(ALICE);
    expect(first.notebooks.map((n: { id: string }) => n.id)).toEqual([nb]);
    expect(first.notes.map((n: { id: string }) => n.id)).toEqual([n1.id, n2.id]);
    expect(first.notes[0].doc).toBeDefined();
    expect(first.hasMore).toBe(false);
    expect(decodeCursor(first.cursor)).toEqual({ [nb]: 2 });

    const idle = await sync(ALICE, first.cursor);
    expect(idle.notes).toEqual([]);
    expect(idle.cursor).toBe(first.cursor);

    await call(ALICE, 'PUT', `/notes/${n1.id}`, { body: { baseVersion: 1, title: 'one!' } });
    const next = await sync(ALICE, first.cursor);
    expect(next.notes.map((n: { id: string; title: string }) => [n.id, n.title])).toEqual([
      [n1.id, 'one!'],
    ]);
    expect(decodeCursor(next.cursor)).toEqual({ [nb]: 3 });
  });

  test('limit cuts the batch short with hasMore, and the follow-up picks up the rest', async () => {
    const nb1 = await makeNotebook(ALICE, 'A');
    const nb2 = await makeNotebook(ALICE, 'B');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await makeNote(ALICE, nb1)).id);
    ids.push((await makeNote(ALICE, nb2)).id);

    const page1 = await sync(ALICE, undefined, 2);
    expect(page1.notes).toHaveLength(2);
    expect(page1.hasMore).toBe(true);

    const page2 = await sync(ALICE, page1.cursor, 2);
    const page3 = page2.hasMore
      ? await sync(ALICE, page2.cursor, 2)
      : { notes: [], hasMore: false };
    const seen = [...page1.notes, ...page2.notes, ...page3.notes].map((n: { id: string }) => n.id);
    expect(seen.sort()).toEqual([...ids].sort());
    expect(page3.hasMore).toBe(false);
  });

  test('a newly shared notebook appears and syncs from seq 0', async () => {
    const mine = await makeNotebook(BOB, 'Bob');
    await makeNote(BOB, mine);
    const first = await sync(BOB);
    expect(first.notebooks).toHaveLength(1);

    const theirs = await makeNotebook(ALICE, 'Alice');
    const a1 = await makeNote(ALICE, theirs, { title: 'old 1' });
    const a2 = await makeNote(ALICE, theirs, { title: 'old 2' });
    await share(ALICE, theirs, BOB, 'read');

    const after = await sync(BOB, first.cursor);
    expect(after.notebooks.map((n: { id: string; role: string }) => [n.id, n.role])).toEqual(
      expect.arrayContaining([
        [mine, 'owner'],
        [theirs, 'read'],
      ]),
    );
    expect(after.notes.map((n: { id: string }) => n.id)).toEqual([a1.id, a2.id]);
    expect(decodeCursor(after.cursor)).toEqual({ [mine]: 1, [theirs]: 2 });
  });

  test('a revoked share disappears from notebooks and from the cursor', async () => {
    const nb = await makeNotebook(ALICE);
    await makeNote(ALICE, nb);
    await share(ALICE, nb, BOB, 'write');
    const first = await sync(BOB);
    expect(first.notebooks.map((n: { id: string }) => n.id)).toEqual([nb]);

    await call(ALICE, 'DELETE', `/notebooks/${nb}/shares/${BOB.sub}`);
    await makeNote(ALICE, nb, { title: 'after revoke' });
    const after = await sync(BOB, first.cursor);
    expect(after.notebooks).toEqual([]);
    expect(after.notes).toEqual([]);
    expect(decodeCursor(after.cursor)).toEqual({});
  });

  test('purges and moves arrive as tombstones', async () => {
    const src = await makeNotebook(ALICE, 'Src');
    const dst = await makeNotebook(ALICE, 'Dst');
    const doomed = await makeNote(ALICE, src);
    const mover = await makeNote(ALICE, src);
    const first = await sync(ALICE);

    await call(ALICE, 'DELETE', `/notes/${doomed.id}`);
    await call(ALICE, 'DELETE', `/notes/${doomed.id}`, { query: { purge: 'true' } });
    await call(ALICE, 'POST', `/notes/${mover.id}/move`, { body: { notebookId: dst } });

    const after = await sync(ALICE, first.cursor);
    const summary = after.notes.map((n: { id: string; notebookId: string; deleted?: boolean }) => [
      n.id,
      n.notebookId,
      n.deleted ?? false,
    ]);
    expect(summary).toEqual(
      expect.arrayContaining([
        [doomed.id, src, true],
        [mover.id, src, true],
        [mover.id, dst, false],
      ]),
    );
  });

  test('a renamed notebook comes through the notebooks list, not as a note', async () => {
    const nb = await makeNotebook(ALICE, 'Before');
    const first = await sync(ALICE);
    await call(ALICE, 'PATCH', `/notebooks/${nb}`, { body: { name: 'After' } });
    const after = await sync(ALICE, first.cursor);
    expect(after.notes).toEqual([]);
    expect(after.notebooks[0].name).toBe('After');
    expect(decodeCursor(after.cursor)).toEqual({ [nb]: 1 });
  });
});

describe('sync gaps (seq allocated but not yet written)', () => {
  /** Allocates the next seq by hand, as a writer that hasn't written its row yet would. */
  function allocateInFlight(nb: string): number {
    const meta = fakes.table.get({ pk: `NB#${nb}`, sk: 'META' }) as { seq: number };
    const seq = meta.seq + 1;
    fakes.table.put({ ...meta, seq });
    return seq;
  }

  /** Lands the in-flight write: a note row at `seq`, written now. */
  function land(nb: string, seq: number, id: string): void {
    fakes.table.put({
      pk: `NB#${nb}`,
      sk: `NOTE#${id}`,
      gsi1pk: `NOTE#${id}`,
      gsi1sk: 'NOTE',
      gsi2pk: `NB#${nb}`,
      gsi2sk: String(seq).padStart(12, '0'),
      id,
      notebookId: nb,
      title: 'late',
      doc: JSON.stringify({ type: 'doc', content: [] }),
      plainText: '',
      tags: [],
      attachments: {},
      version: 1,
      seq,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      writtenAt: new Date().toISOString(),
    });
  }

  async function fourNotes(nb: string): Promise<string> {
    for (let i = 0; i < 4; i++) await makeNote(ALICE, nb);
    const first = await sync(ALICE);
    expect(decodeCursor(first.cursor)).toEqual({ [nb]: 4 });
    return first.cursor;
  }

  test('seq 6 visible while 5 is in flight: 6 is withheld and the cursor stays at 4', async () => {
    const nb = await makeNotebook(ALICE);
    const cursor = await fourNotes(nb);
    const inFlight = allocateInFlight(nb);
    expect(inFlight).toBe(5);
    const six = await makeNote(ALICE, nb, { title: 'six' });
    expect(six.seq).toBe(6);

    const held = await sync(ALICE, cursor);
    expect(held.notes).toEqual([]);
    expect(decodeCursor(held.cursor)).toEqual({ [nb]: 4 });
    expect(held.hasMore).toBe(false); // not a page boundary

    // Seq 5 lands; the next sync returns both, in order.
    land(nb, 5, '01JLATEWRITE0000000000000A');
    const after = await sync(ALICE, held.cursor);
    expect(after.notes.map((n: { seq: number }) => n.seq)).toEqual([5, 6]);
    expect(decodeCursor(after.cursor)).toEqual({ [nb]: 6 });
  });

  test('a gap followed by a row older than 30 s is permanent and skipped', async () => {
    const nb = await makeNotebook(ALICE);
    const cursor = await fourNotes(nb);
    allocateInFlight(nb); // seq 5 never written (crashed)
    const six = await makeNote(ALICE, nb);
    const row = fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${six.id}` });
    fakes.table.put({ ...row, writtenAt: new Date(Date.now() - 60_000).toISOString() });

    const res = await sync(ALICE, cursor);
    expect(res.notes.map((n: { id: string }) => n.id)).toEqual([six.id]);
    expect(decodeCursor(res.cursor)).toEqual({ [nb]: 6 });
  });

  test('rows with no writtenAt (pre-dating the field) count as old', async () => {
    const nb = await makeNotebook(ALICE);
    const cursor = await fourNotes(nb);
    allocateInFlight(nb);
    const six = await makeNote(ALICE, nb);
    const { writtenAt: _, ...row } =
      fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${six.id}` }) ?? {};
    fakes.table.put(row);
    expect(decodeCursor((await sync(ALICE, cursor)).cursor)).toEqual({ [nb]: 6 });
  });

  test('overwritten seqs are not gaps: rapid edits sync straight away', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb); // seq 1
    const first = await sync(ALICE);
    await call(ALICE, 'PUT', `/notes/${note.id}`, { body: { baseVersion: 1, title: 'a' } }); // 2
    await call(ALICE, 'PUT', `/notes/${note.id}`, { body: { baseVersion: 2, title: 'b' } }); // 3
    await call(ALICE, 'DELETE', `/notes/${note.id}`); // 4

    const res = await sync(ALICE, first.cursor);
    expect(res.notes.map((n: { seq: number; title: string }) => [n.seq, n.title])).toEqual([
      [4, 'b'],
    ]);
    expect(decodeCursor(res.cursor)).toEqual({ [nb]: 4 });
    const row = fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${note.id}` });
    expect(row?.supersedes).toEqual([1, 2, 3]);
  });

  test('trailing allocated-but-unwritten seqs past the last row are fine', async () => {
    const nb = await makeNotebook(ALICE);
    const cursor = await fourNotes(nb);
    allocateInFlight(nb);
    const res = await sync(ALICE, cursor);
    expect(res.notes).toEqual([]);
    expect(decodeCursor(res.cursor)).toEqual({ [nb]: 4 });
    expect(res.hasMore).toBe(false);
  });
});
