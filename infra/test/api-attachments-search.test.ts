import { createHash } from 'node:crypto';
import type { Doc } from '@kittennote/core/model';
import { forgetKnownUsers } from '../lambda/api/shared/users';
import { ALICE, BOB, call, makeNote, makeNotebook, share, textDoc } from './api-helpers';
import { installFakes } from './fakes';

let fakes: ReturnType<typeof installFakes>;

beforeEach(() => {
  fakes = installFakes();
  forgetKnownUsers();
});

const bytes = 'fake png bytes';
const sha = createHash('sha256').update(bytes).digest('hex');

function imageDoc(id: string): Doc {
  return {
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Look:' }] },
      { type: 'image', attrs: { src: `kn-attachment:${id}`, alt: 'cat.png' } },
    ],
  };
}

describe('attachments', () => {
  test('upload-url presigns a PUT whose signature covers the checksum header', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const res = await call(ALICE, 'POST', `/notes/${note.id}/attachments/upload-url`, {
      body: { sha256: sha, mime: 'image/png', size: bytes.length },
    });
    expect(res.status).toBe(200);
    const checksum = Buffer.from(sha, 'hex').toString('base64');
    expect(res.body.exists).toBe(false);
    expect(res.body.headers).toEqual({
      'Content-Type': 'image/png',
      'x-amz-checksum-sha256': checksum,
    });
    const url = new URL(res.body.url);
    expect(url.pathname).toBe(`/attachments/${sha}`);
    const signed = url.searchParams.get('X-Amz-SignedHeaders') ?? '';
    expect(signed.split(';')).toEqual(
      expect.arrayContaining(['content-type', 'x-amz-checksum-sha256']),
    );
    // The checksum must travel as a header, not be hoisted into the query string.
    expect(url.searchParams.get('x-amz-checksum-sha256')).toBeNull();
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
  });

  test('upload-url reports exists for bytes already stored', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    fakes.objects.set(`attachments/${sha}`, bytes);
    const res = await call(ALICE, 'POST', `/notes/${note.id}/attachments/upload-url`, {
      body: { sha256: sha, mime: 'image/png', size: bytes.length },
    });
    expect(res.body.exists).toBe(true);
  });

  test('upload-url validates hash, mime and size (100 MB cap → 413)', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const path = `/notes/${note.id}/attachments/upload-url`;
    expect(
      (await call(ALICE, 'POST', path, { body: { sha256: 'ABC', mime: 'image/png', size: 1 } }))
        .status,
    ).toBe(400);
    expect(
      (await call(ALICE, 'POST', path, { body: { sha256: sha, mime: 'nope', size: 1 } })).status,
    ).toBe(400);
    expect(
      (await call(ALICE, 'POST', path, { body: { sha256: sha, mime: 'image/png', size: 0 } }))
        .status,
    ).toBe(400);
    const big = await call(ALICE, 'POST', path, {
      body: { sha256: sha, mime: 'image/png', size: 100 * 1024 * 1024 + 1 },
    });
    expect(big.status).toBe(413);
  });

  test('confirm HEADs the object: 400 when missing, else adds it, bumping version and seq', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const path = `/notes/${note.id}/attachments`;
    const body = { sha256: sha, mime: 'image/png', filename: 'cat.png', width: 10, height: 20 };
    const missing = await call(ALICE, 'POST', path, { body });
    expect(missing.status).toBe(400);

    fakes.objects.set(`attachments/${sha}`, bytes);
    const res = await call(ALICE, 'POST', path, { body });
    expect(res.status).toBe(200);
    expect(res.body.attachments[sha]).toEqual({
      id: sha,
      mime: 'image/png',
      size: bytes.length,
      filename: 'cat.png',
      width: 10,
      height: 20,
    });
    // A confirm is a write like any other: version and seq both move.
    expect(res.body.version).toBe(2);
    expect(res.body.seq).toBe(2);

    // Referencing it in the doc makes it the list thumbnail.
    const upd = await call(ALICE, 'PUT', `/notes/${note.id}`, {
      body: { baseVersion: 2, doc: imageDoc(sha) },
    });
    expect(upd.body.conflictCopy).toBeUndefined();
    const list = await call(ALICE, 'GET', `/notebooks/${nb}/notes`);
    expect(list.body.items[0].thumbnailId).toBe(sha);
  });

  test('import flow: a doc may reference attachments before they are confirmed', async () => {
    const nb = await makeNotebook(ALICE);
    // The importer creates the note with its final doc first...
    const note = await makeNote(ALICE, nb, { doc: imageDoc(sha) });
    expect(note.attachments).toEqual({});
    // ...and until the bytes are confirmed, the map (not the doc) governs access.
    expect((await call(ALICE, 'GET', `/notes/${note.id}/attachments/${sha}`)).status).toBe(404);

    fakes.objects.set(`attachments/${sha}`, bytes);
    const confirmed = await call(ALICE, 'POST', `/notes/${note.id}/attachments`, {
      body: { sha256: sha, mime: 'image/png' },
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.version).toBe(2);
    expect((await call(ALICE, 'GET', `/notes/${note.id}/attachments/${sha}`)).status).toBe(200);

    // The thumbnail can only be known once the image is confirmed.
    const list = await call(ALICE, 'GET', `/notebooks/${nb}/notes`);
    expect(list.body.items[0].thumbnailId).toBe(sha);
  });

  test("GET is refused (404) for ids not in the note's attachments map", async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    const other = await makeNote(ALICE, nb);
    fakes.objects.set(`attachments/${sha}`, bytes);
    await call(ALICE, 'POST', `/notes/${other.id}/attachments`, {
      body: { sha256: sha, mime: 'image/png' },
    });

    const refused = await call(ALICE, 'GET', `/notes/${note.id}/attachments/${sha}`);
    expect(refused.status).toBe(404);
    expect((await call(ALICE, 'GET', `/notes/${note.id}/attachments/not-a-hash`)).status).toBe(404);

    const allowed = await call(ALICE, 'GET', `/notes/${other.id}/attachments/${sha}`);
    expect(allowed.status).toBe(200);
    const url = new URL(allowed.body.url);
    expect(url.pathname).toBe(`/attachments/${sha}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
  });

  test('a read share can fetch attachments but not upload', async () => {
    const nb = await makeNotebook(ALICE);
    const note = await makeNote(ALICE, nb);
    fakes.objects.set(`attachments/${sha}`, bytes);
    await call(ALICE, 'POST', `/notes/${note.id}/attachments`, {
      body: { sha256: sha, mime: 'image/png' },
    });
    await share(ALICE, nb, BOB, 'read');
    expect((await call(BOB, 'GET', `/notes/${note.id}/attachments/${sha}`)).status).toBe(200);
    expect(
      (
        await call(BOB, 'POST', `/notes/${note.id}/attachments`, {
          body: { sha256: sha, mime: 'image/png' },
        })
      ).status,
    ).toBe(403);
  });
});

describe('search', () => {
  test('all terms must match; title hits rank higher; highlight wraps the match', async () => {
    const nb = await makeNotebook(ALICE);
    const body = await makeNote(ALICE, nb, {
      title: 'Groceries',
      doc: textDoc('Remember to buy cat food and milk for the kitchen'),
    });
    const title = await makeNote(ALICE, nb, { title: 'Cat food brands', doc: textDoc('Various') });
    await makeNote(ALICE, nb, { title: 'Dog food', doc: textDoc('No felines here') });

    const res = await call(ALICE, 'GET', '/search', { query: { q: 'CAT food' } });
    expect(res.status).toBe(200);
    expect(res.body.items.map((r: { id: string }) => r.id)).toEqual([title.id, body.id]);
    expect(res.body.items[0].score).toBeGreaterThan(res.body.items[1].score);
    expect(res.body.items[1].highlight).toBe('Remember to buy «cat» food and milk for the kitchen');
    expect(res.body.items[0].highlight).toBe('«Cat» food brands');
  });

  test('matches tags, filters by tag and notebook, honours limit, skips trash', async () => {
    const nb1 = await makeNotebook(ALICE, 'One');
    const nb2 = await makeNotebook(ALICE, 'Two');
    const a = await makeNote(ALICE, nb1, { title: 'Alpha', tags: ['recipe'] });
    const b = await makeNote(ALICE, nb2, { title: 'Beta', tags: ['recipe'] });
    const c = await makeNote(ALICE, nb2, { title: 'Gamma recipe' });
    const gone = await makeNote(ALICE, nb2, { title: 'Recipe in trash' });
    await call(ALICE, 'DELETE', `/notes/${gone.id}`);

    const all = await call(ALICE, 'GET', '/search', { query: { q: 'recipe' } });
    expect(all.body.items.map((r: { id: string }) => r.id).sort()).toEqual(
      [a.id, b.id, c.id].sort(),
    );

    const byTag = await call(ALICE, 'GET', '/search', { query: { q: 'recipe', tag: 'RECIPE' } });
    expect(byTag.body.items.map((r: { id: string }) => r.id).sort()).toEqual([a.id, b.id].sort());

    const byNb = await call(ALICE, 'GET', '/search', { query: { q: 'recipe', notebookId: nb1 } });
    expect(byNb.body.items.map((r: { id: string }) => r.id)).toEqual([a.id]);

    const limited = await call(ALICE, 'GET', '/search', { query: { q: 'recipe', limit: '1' } });
    expect(limited.body.items).toHaveLength(1);
  });

  test("never returns notes from notebooks the caller can't see", async () => {
    const nb = await makeNotebook(ALICE);
    await makeNote(ALICE, nb, { title: 'Secret plan' });
    await call(BOB, 'GET', '/me');
    expect((await call(BOB, 'GET', '/search', { query: { q: 'secret' } })).body.items).toEqual([]);
    expect(
      (await call(BOB, 'GET', '/search', { query: { q: 'secret', notebookId: nb } })).status,
    ).toBe(404);
  });

  test('q is required and limit must be a positive integer', async () => {
    expect((await call(ALICE, 'GET', '/search', { query: { q: '  ' } })).status).toBe(400);
    expect((await call(ALICE, 'GET', '/search', { query: { q: 'x', limit: '-1' } })).status).toBe(
      400,
    );
  });
});
