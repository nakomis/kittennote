import { newId } from '@kittennote/core/model';
import { forgetKnownUsers } from '../lambda/api/shared/users';
import { ALICE, BOB, call, makeNote, makeNotebook, share, textDoc } from './api-helpers';
import { installFakes } from './fakes';

let fakes: ReturnType<typeof installFakes>;

beforeEach(() => {
  fakes = installFakes();
  forgetKnownUsers();
});

describe('notes', () => {
  test('create, get and list (newest first, tag filter)', async () => {
    const nb = await makeNotebook(ALICE);
    const a = await makeNote(ALICE, nb, {
      title: 'First',
      tags: ['Food', ' food ', 'x'],
      updatedAt: '2026-01-01T00:00:00Z',
      createdAt: '2025-12-01T00:00:00Z',
    });
    expect(a).toMatchObject({
      title: 'First',
      tags: ['Food', 'x'],
      version: 1,
      seq: 1,
      plainText: 'Hello world',
      createdAt: '2025-12-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      attachments: {},
    });
    const b = await makeNote(ALICE, nb, { title: 'Second', sourceUrl: 'https://example.com' });

    const got = await call(ALICE, 'GET', `/notes/${a.id}`);
    expect(got.status).toBe(200);
    expect(got.body.doc).toEqual(textDoc('Hello world'));

    const list = await call(ALICE, 'GET', `/notebooks/${nb}/notes`);
    expect(list.body.items.map((n: { id: string }) => n.id)).toEqual([b.id, a.id]);
    expect(list.body.items[0]).toMatchObject({
      snippet: 'Hello world',
      sourceUrl: 'https://example.com',
    });
    expect(list.body.items[0].doc).toBeUndefined();

    const tagged = await call(ALICE, 'GET', `/notebooks/${nb}/notes`, { query: { tag: 'FOOD' } });
    expect(tagged.body.items.map((n: { id: string }) => n.id)).toEqual([a.id]);
  });

  test('rejects invalid docs, bad ids and unsafe source URLs', async () => {
    const nb = await makeNotebook(ALICE);
    const path = `/notebooks/${nb}/notes`;
    const bad = [
      { title: 'x', doc: { type: 'doc', content: [{ type: 'script' }] } },
      { title: 'x' },
      { title: 'x', doc: textDoc('y'), id: 'nope' },
      { title: 'x', doc: textDoc('y'), sourceUrl: 'javascript:alert(1)' },
      { title: 'x', doc: textDoc('y'), tags: 'nope' },
      { title: 'x', doc: textDoc('y'), createdAt: 'yesterday' },
      { title: 42, doc: textDoc('y') },
    ];
    for (const body of bad) {
      const res = await call(ALICE, 'POST', path, { body });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('bad_request');
    }
    expect((await call(ALICE, 'POST', path, { body: [] })).status).toBe(400);
  });

  test('docs over 4 MB are 413', async () => {
    const nb = await makeNotebook(ALICE);
    const res = await call(ALICE, 'POST', `/notebooks/${nb}/notes`, {
      body: { title: 'Big', doc: textDoc('x'.repeat(4 * 1024 * 1024 + 1)) },
    });
    expect(res.status).toBe(413);
    expect(res.body.error).toBe('too_large');
  });

  test('docs over 300 KB are stored in S3 and read back transparently', async () => {
    const nb = await makeNotebook(ALICE);
    const big = textDoc('y'.repeat(400 * 1024));
    const note = await makeNote(ALICE, nb, { doc: big });
    const row = fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${note.id}` });
    expect(row?.doc).toBeUndefined();
    expect(row?.docKey).toBe(`docs/${note.id}/1.json`);
    expect(Buffer.byteLength(String(row?.plainText))).toBeLessThanOrEqual(100 * 1024);
    expect(fakes.objects.has(`docs/${note.id}/1.json`)).toBe(true);
    const got = await call(ALICE, 'GET', `/notes/${note.id}`);
    expect(got.body.doc).toEqual(big);

    // Shrinking it brings the doc back inline.
    const upd = await call(ALICE, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 1, doc: textDoc('small') },
    });
    expect(upd.status).toBe(200);
    const row2 = fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${note.id}` });
    expect(row2?.docKey).toBeUndefined();
    expect(JSON.parse(String(row2?.doc))).toEqual(textDoc('small'));
  });

  test('create is idempotent on a client-supplied id', async () => {
    const nb = await makeNotebook(ALICE);
    const id = newId();
    const first = await call(ALICE, 'POST', `/notebooks/${nb}/notes`, {
      body: { id, title: 'Offline', doc: textDoc('one') },
    });
    expect(first.status).toBe(201);
    expect(first.body.id).toBe(id);
    const again = await call(ALICE, 'POST', `/notebooks/${nb}/notes`, {
      body: { id, title: 'Offline', doc: textDoc('one') },
    });
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    const notes = fakes.table.all().filter((i) => String(i.sk).startsWith('NOTE#'));
    expect(notes).toHaveLength(1);
  });

  test("a client id already used in someone else's notebook is 409", async () => {
    const nbA = await makeNotebook(ALICE);
    const nbB = await makeNotebook(BOB);
    const id = newId();
    await makeNote(ALICE, nbA, { id });
    const res = await call(BOB, 'POST', `/notebooks/${nbB}/notes`, {
      body: { id, title: 't', doc: textDoc('x') },
    });
    expect(res.status).toBe(409);
  });

  test('an unshared note is 404 for every route, never 403', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    await call(BOB, 'GET', '/me');
    const routes: [string, string, unknown?][] = [
      ['GET', `/notes/${note.id}`],
      ['PUT', `/notes/${note.id}`, { baseVersion: 1, title: 'x' }],
      ['DELETE', `/notes/${note.id}`],
      ['POST', `/notes/${note.id}/restore`],
      ['POST', `/notes/${note.id}/move`, { notebookId: nb }],
      [
        'POST',
        `/notes/${note.id}/attachments/upload-url`,
        { sha256: 'a'.repeat(64), mime: 'image/png', size: 1 },
      ],
      ['POST', `/notes/${note.id}/attachments`, { sha256: 'a'.repeat(64), mime: 'image/png' }],
      ['GET', `/notes/${note.id}/attachments/${'a'.repeat(64)}`],
    ];
    for (const [method, path, body] of routes) {
      const res = await call(BOB, method, path, { body });
      expect([method, path, res.status]).toEqual([method, path, 404]);
    }
    expect((await call(BOB, 'GET', `/notes/${newId()}`)).status).toBe(404);
    expect((await call(BOB, 'GET', '/notes/garbage')).status).toBe(404);
  });

  test('a read share can read but not write (403)', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    await share(ALICE, nb, BOB, 'read');

    expect((await call(BOB, 'GET', `/notes/${note.id}`)).status).toBe(200);
    expect((await call(BOB, 'GET', `/notebooks/${nb}/notes`)).status).toBe(200);

    const writes: [string, string, unknown?][] = [
      ['POST', `/notebooks/${nb}/notes`, { title: 't', doc: textDoc('x') }],
      ['PUT', `/notes/${note.id}`, { baseVersion: 1, title: 'x' }],
      ['DELETE', `/notes/${note.id}`],
      ['POST', `/notes/${note.id}/restore`],
      [
        'POST',
        `/notes/${note.id}/attachments/upload-url`,
        { sha256: 'a'.repeat(64), mime: 'image/png', size: 1 },
      ],
    ];
    for (const [method, path, body] of writes) {
      const res = await call(BOB, method, path, { body });
      expect([method, path, res.status]).toEqual([method, path, 403]);
      expect(res.body.error).toBe('forbidden');
    }
  });

  test('a write share can create and edit', async () => {
    const nb = await makeNotebook(ALICE);
    await share(ALICE, nb, BOB, 'write');
    const note = await makeNote(BOB, nb, { title: 'By Bob' });
    const res = await call(BOB, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 1, title: 'Edited' },
    });
    expect(res.status).toBe(200);
    expect(res.body.note).toMatchObject({ title: 'Edited', version: 2 });
  });

  test('update with the current baseVersion bumps version and seq', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb, { sourceUrl: 'https://example.com' });
    const res = await call(ALICE, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 1, title: 'New', doc: textDoc('changed'), tags: ['t'], sourceUrl: null },
    });
    expect(res.status).toBe(200);
    expect(res.body.conflictCopy).toBeUndefined();
    expect(res.body.note).toMatchObject({
      title: 'New',
      plainText: 'changed',
      tags: ['t'],
      version: 2,
      seq: 2,
    });
    expect(res.body.note.sourceUrl).toBeUndefined();
  });

  test('a stale baseVersion leaves the original alone and saves a conflict copy', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb, { title: 'Shopping' });
    await call(ALICE, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 1, doc: textDoc('from phone') },
    });

    const res = await call(ALICE, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 1, doc: textDoc('from laptop') },
    });
    expect(res.status).toBe(200);
    expect(res.body.note).toMatchObject({ id: note.id, version: 2, plainText: 'from phone' });
    expect(res.body.conflictCopy).toMatchObject({
      notebookId: nb,
      title: 'Shopping (conflict copy)',
      plainText: 'from laptop',
      version: 1,
    });
    expect(res.body.conflictCopy.id).not.toBe(note.id);
    const list = await call(ALICE, 'GET', `/notebooks/${nb}/notes`);
    expect(list.body.items).toHaveLength(2);
  });

  test('a conflict detected only by the conditional write also yields a copy', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb, { title: 'Race' });
    // Simulate a concurrent writer landing between our read and our conditional update.
    const { UpdateCommand } = await import('@aws-sdk/lib-dynamodb');
    let raced = false;
    const original = fakes.table.put.bind(fakes.table);
    fakes.ddbMock
      .on(UpdateCommand, {
        ConditionExpression: '#version = :baseVersion AND attribute_not_exists(#deleted)',
      })
      .callsFake(() => {
        if (!raced) {
          raced = true;
          const row = fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${note.id}` });
          original({ ...row, version: 2, title: 'Theirs' });
        }
        const err = new Error('failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      });
    const res = await call(ALICE, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 1, title: 'Mine' },
    });
    expect(res.status).toBe(200);
    expect(res.body.note.title).toBe('Theirs');
    expect(res.body.conflictCopy.title).toBe('Mine (conflict copy)');
  });

  test('update validates baseVersion', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const res = await call(ALICE, 'PUT', `/notes/${note.id}`, { body: { title: 'x' } });
    expect(res.status).toBe(400);
  });

  test('trash, list trash, restore', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const trashed = await call(ALICE, 'DELETE', `/notes/${note.id}`);
    expect(trashed.status).toBe(200);
    expect(trashed.body.trashedAt).toBeDefined();
    expect(trashed.body.version).toBe(2);
    // Trashing again is a no-op.
    expect((await call(ALICE, 'DELETE', `/notes/${note.id}`)).body.version).toBe(2);

    expect((await call(ALICE, 'GET', `/notebooks/${nb}/notes`)).body.items).toEqual([]);
    const trash = await call(ALICE, 'GET', '/trash');
    expect(trash.body.items.map((n: { id: string }) => n.id)).toEqual([note.id]);

    const restored = await call(ALICE, 'POST', `/notes/${note.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.trashedAt).toBeUndefined();
    expect((await call(ALICE, 'POST', `/notes/${note.id}/restore`)).body.version).toBe(3);
    expect((await call(ALICE, 'GET', '/trash')).body.items).toEqual([]);
  });

  test('trash lists only notebooks the caller can write', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    await call(ALICE, 'DELETE', `/notes/${note.id}`);
    await share(ALICE, nb, BOB, 'read');
    expect((await call(BOB, 'GET', '/trash')).body.items).toEqual([]);
  });

  test('purge works only from the trash and leaves a tombstone', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const early = await call(ALICE, 'DELETE', `/notes/${note.id}`, { query: { purge: 'true' } });
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('conflict');

    await call(ALICE, 'DELETE', `/notes/${note.id}`);
    const purged = await call(ALICE, 'DELETE', `/notes/${note.id}`, { query: { purge: 'true' } });
    expect(purged.status).toBe(204);
    expect(purged.body).toBeUndefined();

    const row = fakes.table.get({ pk: `NB#${nb}`, sk: `NOTE#${note.id}` });
    expect(row).toMatchObject({ deleted: true, gsi2pk: `NB#${nb}` });
    expect(row?.gsi1pk).toBeUndefined();
    expect(row?.doc).toBeUndefined();
    expect((await call(ALICE, 'GET', `/notes/${note.id}`)).status).toBe(404);
    expect((await call(ALICE, 'GET', '/trash')).body.items).toEqual([]);
  });

  test('a read share cannot purge (403)', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    await call(ALICE, 'DELETE', `/notes/${note.id}`);
    await share(ALICE, nb, BOB, 'read');
    const res = await call(BOB, 'DELETE', `/notes/${note.id}`, { query: { purge: 'true' } });
    expect(res.status).toBe(403);
  });

  test('move keeps the id, tombstones the source, and needs write on both sides', async () => {
    const src = await makeNotebook(ALICE, 'Src');
    const dst = await makeNotebook(ALICE, 'Dst');
    const note = await makeNote(ALICE, src);

    const res = await call(ALICE, 'POST', `/notes/${note.id}/move`, { body: { notebookId: dst } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: note.id, notebookId: dst, version: 2 });
    expect(fakes.table.get({ pk: `NB#${src}`, sk: `NOTE#${note.id}` })?.deleted).toBe(true);
    expect((await call(ALICE, 'GET', `/notes/${note.id}`)).body.notebookId).toBe(dst);

    // And back again, over the tombstone.
    const back = await call(ALICE, 'POST', `/notes/${note.id}/move`, { body: { notebookId: src } });
    expect(back.status).toBe(200);
    expect(back.body.notebookId).toBe(src);

    // Same notebook is a no-op.
    const same = await call(ALICE, 'POST', `/notes/${note.id}/move`, { body: { notebookId: src } });
    expect(same.body.version).toBe(3);
  });

  test('move into an invisible notebook is 404; into a read share is 403', async () => {
    const src = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, src);
    const bobs = await makeNotebook(BOB);
    expect(
      (await call(ALICE, 'POST', `/notes/${note.id}/move`, { body: { notebookId: bobs } })).status,
    ).toBe(404);
    await share(BOB, bobs, ALICE, 'read');
    expect(
      (await call(ALICE, 'POST', `/notes/${note.id}/move`, { body: { notebookId: bobs } })).status,
    ).toBe(403);
    expect((await call(ALICE, 'POST', `/notes/${note.id}/move`, { body: {} })).status).toBe(400);
  });

  test('a note cannot be written into a deleted notebook', async () => {
    const nb = await makeNotebook(ALICE);
    await call(ALICE, 'DELETE', `/notebooks/${nb}`);
    // Even with the access row restored by hand, nextSeq refuses a deleted META.
    fakes.table.put({ pk: `USER#${ALICE.sub}`, sk: `NBACCESS#${nb}`, role: 'owner' });
    const res = await call(ALICE, 'POST', `/notebooks/${nb}/notes`, {
      body: { title: 't', doc: textDoc('x') },
    });
    expect(res.status).toBe(404);
  });
});

describe('tags', () => {
  test('lists counts across visible live notes and renames on writable notes', async () => {
    const nb = await makeNotebook(ALICE);
    const n1 = await makeNote(ALICE, nb, { tags: ['Food', 'urgent'] });
    await makeNote(ALICE, nb, { tags: ['food'] });
    const trashed = await makeNote(ALICE, nb, { tags: ['gone'] });
    await call(ALICE, 'DELETE', `/notes/${trashed.id}`);

    const list = await call(ALICE, 'GET', '/tags');
    expect(list.body.items).toEqual([
      { name: 'Food', count: 2 },
      { name: 'urgent', count: 1 },
    ]);

    const renamed = await call(ALICE, 'POST', '/tags/rename', {
      body: { from: 'FOOD', to: 'Meals' },
    });
    expect(renamed.body).toEqual({ updated: 2 });
    const note = await call(ALICE, 'GET', `/notes/${n1.id}`);
    expect(note.body).toMatchObject({ tags: ['Meals', 'urgent'], version: 2 });
  });

  test('rename skips notebooks the caller can only read', async () => {
    const nb = await makeNotebook(ALICE);
    await makeNote(ALICE, nb, { tags: ['x'] });
    await share(ALICE, nb, BOB, 'read');
    expect(
      (await call(BOB, 'POST', '/tags/rename', { body: { from: 'x', to: 'y' } })).body,
    ).toEqual({
      updated: 0,
    });
    expect((await call(BOB, 'GET', '/tags')).body.items).toEqual([{ name: 'x', count: 1 }]);
    expect((await call(BOB, 'POST', '/tags/rename', { body: { from: ' ', to: 'y' } })).status).toBe(
      400,
    );
  });
});
