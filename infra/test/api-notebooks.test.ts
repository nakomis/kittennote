import { newId } from '@kittennote/core/model';
import { forgetKnownUsers } from '../lambda/api/shared/users';
import { ALICE, BOB, CAROL, call, makeNote, makeNotebook, share } from './api-helpers';
import { installFakes } from './fakes';

let fakes: ReturnType<typeof installFakes>;

beforeEach(() => {
  fakes = installFakes();
  forgetKnownUsers();
});

describe('identity', () => {
  test('a request without a sub is 401', async () => {
    const res = await call(null, 'GET', '/me');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('unauthorised');
  });

  test('first call upserts the profile, indexed by lowercased email', async () => {
    const res = await call({ sub: 'u1', email: 'Mixed@Example.com' }, 'GET', '/me');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'u1', email: 'Mixed@Example.com' });
    const profile = fakes.table.get({ pk: 'USER#u1', sk: 'PROFILE' });
    expect(profile).toMatchObject({ gsi1pk: 'EMAIL#mixed@example.com', gsi1sk: 'USER' });
  });

  test('a changed email rewrites the profile', async () => {
    await call({ sub: 'u1', email: 'old@example.com' }, 'GET', '/me');
    forgetKnownUsers();
    await call({ sub: 'u1', email: 'new@example.com' }, 'GET', '/me');
    expect(fakes.table.get({ pk: 'USER#u1', sk: 'PROFILE' })?.email).toBe('new@example.com');
  });

  test('unknown routes are 404 not_found', async () => {
    const res = await call(ALICE, 'GET', '/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('not_found');
  });

  test('invalid JSON is 400', async () => {
    const { handle } = await import('../lambda/api/router');
    const res = await handle({
      rawPath: '/notebooks',
      body: '{not json',
      requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims: { sub: 'x' } } } },
    } as never);
    expect(res.statusCode).toBe(400);
  });

  test('base64 bodies are decoded', async () => {
    const { handle } = await import('../lambda/api/router');
    const res = await handle({
      rawPath: '/notebooks',
      body: Buffer.from(JSON.stringify({ name: 'B64' })).toString('base64'),
      isBase64Encoded: true,
      requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims: { sub: 'x' } } } },
    } as never);
    expect(res.statusCode).toBe(201);
  });

  test('unexpected errors are 500 internal', async () => {
    fakes.ddbMock.reset();
    fakes.ddbMock.rejects(new Error('boom'));
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await call(ALICE, 'GET', '/notebooks');
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('internal');
    spy.mockRestore();
  });
});

describe('notebooks', () => {
  test('create writes META and the owner access row; list shows role and noteCount', async () => {
    const id = await makeNotebook(ALICE, 'Recipes');
    expect(fakes.table.get({ pk: `NB#${id}`, sk: 'META' })).toMatchObject({
      name: 'Recipes',
      ownerId: ALICE.sub,
      seq: 0,
    });
    expect(fakes.table.get({ pk: `USER#${ALICE.sub}`, sk: `NBACCESS#${id}` })?.role).toBe('owner');
    await makeNote(ALICE, id);
    const res = await call(ALICE, 'GET', '/notebooks');
    expect(res.body.items).toEqual([
      expect.objectContaining({ id, name: 'Recipes', role: 'owner', noteCount: 1, seq: 1 }),
    ]);
  });

  test('rejects a blank name', async () => {
    const res = await call(ALICE, 'POST', '/notebooks', { body: { name: '   ' } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('bad_request');
  });

  test('an unshared notebook is 404, never 403', async () => {
    const id = await makeNotebook(ALICE);
    for (const [method, path] of [
      ['GET', `/notebooks/${id}/notes`],
      ['PATCH', `/notebooks/${id}`],
      ['DELETE', `/notebooks/${id}`],
      ['GET', `/notebooks/${id}/shares`],
      ['POST', `/notebooks/${id}/notes`],
    ]) {
      const res = await call(BOB, method, path, { body: { name: 'x', title: 'x' } });
      expect([method, path, res.status]).toEqual([method, path, 404]);
      expect(res.body.error).toBe('not_found');
    }
  });

  test('a nonexistent or malformed notebook id is 404', async () => {
    expect((await call(ALICE, 'GET', `/notebooks/${newId()}/notes`)).status).toBe(404);
    expect((await call(ALICE, 'GET', '/notebooks/not-an-id/notes')).status).toBe(404);
  });

  test('only the owner renames (write share gets 403)', async () => {
    const id = await makeNotebook(ALICE, 'Old');
    await share(ALICE, id, BOB, 'write');
    const denied = await call(BOB, 'PATCH', `/notebooks/${id}`, { body: { name: 'Hijack' } });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('forbidden');

    const res = await call(ALICE, 'PATCH', `/notebooks/${id}`, { body: { name: 'New' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, name: 'New', role: 'owner', seq: 1 });
  });

  test('delete is owner-only, refuses live notes, and removes access and shares', async () => {
    const id = await makeNotebook(ALICE);
    await share(ALICE, id, BOB, 'write');
    const note = await makeNote(ALICE, id);

    expect((await call(BOB, 'DELETE', `/notebooks/${id}`)).status).toBe(403);
    const blocked = await call(ALICE, 'DELETE', `/notebooks/${id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe('conflict');

    expect((await call(ALICE, 'DELETE', `/notes/${note.id}`)).status).toBe(200);
    expect((await call(ALICE, 'DELETE', `/notebooks/${id}`)).status).toBe(204);

    expect(fakes.table.get({ pk: `NB#${id}`, sk: 'META' })?.deleted).toBe(true);
    expect(fakes.table.get({ pk: `USER#${ALICE.sub}`, sk: `NBACCESS#${id}` })).toBeUndefined();
    expect(fakes.table.get({ pk: `USER#${BOB.sub}`, sk: `NBACCESS#${id}` })).toBeUndefined();
    expect(fakes.table.get({ pk: `NB#${id}`, sk: `SHARE#${BOB.sub}` })).toBeUndefined();
    expect(fakes.table.get({ pk: `NB#${id}`, sk: `NOTE#${note.id}` })).toBeUndefined();
    expect((await call(ALICE, 'GET', '/notebooks')).body.items).toEqual([]);
    expect((await call(ALICE, 'GET', `/notebooks/${id}/notes`)).status).toBe(404);
  });
});

describe('shares', () => {
  test('owner shares by email; grantee sees the notebook with their role', async () => {
    const id = await makeNotebook(ALICE, 'Shared');
    await share(ALICE, id, BOB, 'read');
    const list = await call(BOB, 'GET', '/notebooks');
    expect(list.body.items).toEqual([
      expect.objectContaining({ id, role: 'read', ownerId: ALICE.sub }),
    ]);

    const shares = await call(ALICE, 'GET', `/notebooks/${id}/shares`);
    expect(shares.body.items).toEqual([
      expect.objectContaining({ notebookId: id, userId: BOB.sub, email: BOB.email, role: 'read' }),
    ]);
  });

  test('changing a role keeps createdAt and updates the access row', async () => {
    const id = await makeNotebook(ALICE);
    await share(ALICE, id, BOB, 'read');
    const before = fakes.table.get({ pk: `NB#${id}`, sk: `SHARE#${BOB.sub}` });
    await share(ALICE, id, BOB, 'write');
    const after = fakes.table.get({ pk: `NB#${id}`, sk: `SHARE#${BOB.sub}` });
    expect(after).toMatchObject({ role: 'write', createdAt: before?.createdAt });
    expect(fakes.table.get({ pk: `USER#${BOB.sub}`, sk: `NBACCESS#${id}` })?.role).toBe('write');
  });

  test('sharing with an unknown email is 404 unknown_user', async () => {
    const id = await makeNotebook(ALICE);
    const res = await call(ALICE, 'PUT', `/notebooks/${id}/shares`, {
      body: { email: 'nobody@example.com', role: 'read' },
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('unknown_user');
  });

  test("can't share with yourself, or with a bad role", async () => {
    const id = await makeNotebook(ALICE);
    const self = await call(ALICE, 'PUT', `/notebooks/${id}/shares`, {
      body: { email: ALICE.email, role: 'read' },
    });
    expect(self.status).toBe(400);
    const bad = await call(ALICE, 'PUT', `/notebooks/${id}/shares`, {
      body: { email: BOB.email, role: 'owner' },
    });
    expect(bad.status).toBe(400);
  });

  test('only the owner manages shares; a write grantee gets 403', async () => {
    const id = await makeNotebook(ALICE);
    await share(ALICE, id, BOB, 'write');
    await call(CAROL, 'GET', '/me');
    expect((await call(BOB, 'GET', `/notebooks/${id}/shares`)).status).toBe(403);
    const res = await call(BOB, 'PUT', `/notebooks/${id}/shares`, {
      body: { email: CAROL.email, role: 'read' },
    });
    expect(res.status).toBe(403);
  });

  test('the grantee may leave; another grantee may not remove them', async () => {
    const id = await makeNotebook(ALICE);
    await share(ALICE, id, BOB, 'write');
    await share(ALICE, id, CAROL, 'read');
    expect((await call(CAROL, 'DELETE', `/notebooks/${id}/shares/${BOB.sub}`)).status).toBe(403);
    expect((await call(BOB, 'DELETE', `/notebooks/${id}/shares/${BOB.sub}`)).status).toBe(204);
    expect((await call(BOB, 'GET', `/notebooks/${id}/notes`)).status).toBe(404);
    expect((await call(BOB, 'DELETE', `/notebooks/${id}/shares/${BOB.sub}`)).status).toBe(404);
  });

  test('the owner revokes; revoking a missing share is 404', async () => {
    const id = await makeNotebook(ALICE);
    await share(ALICE, id, BOB, 'read');
    expect((await call(ALICE, 'DELETE', `/notebooks/${id}/shares/${BOB.sub}`)).status).toBe(204);
    expect((await call(ALICE, 'DELETE', `/notebooks/${id}/shares/${BOB.sub}`)).status).toBe(404);
  });
});
