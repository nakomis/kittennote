/**
 * End-to-end smoke test against a DEPLOYED sandbox API, signed in as two real Cognito users.
 *
 *   pnpm --filter kittennote-infra smoke-test
 *
 * Users `knsmoke` and `sandboxmum` live in the sandbox pool; their passwords are in the macOS
 * Keychain (service "kittennote", account = email). Sign-in uses ADMIN_USER_PASSWORD_AUTH on the
 * sandbox MCP client, which only sandbox enables (see web-stack.ts) and which needs IAM credentials.
 *
 * Everything it creates lives in notebooks named "smoke-<timestamp>", deleted at the end.
 */
import { execFileSync } from 'node:child_process';
import {
  AdminInitiateAuthCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { fromIni } from '@aws-sdk/credential-providers';
import { ApiRequestError, docFromPlainText, KittenNoteClient, sha256Hex } from '@kittennote/core';

const REGION = 'eu-west-2';
const credentials = fromIni({ profile: process.env.AWS_PROFILE ?? 'nakom.is-sandbox' });
const ssm = new SSMClient({ region: REGION, credentials });
const cognito = new CognitoIdentityProviderClient({ region: REGION, credentials });

const param = async (name: string) =>
  (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value as string;

const keychain = (account: string) =>
  execFileSync('security', ['find-generic-password', '-s', 'kittennote', '-a', account, '-w'])
    .toString()
    .trim();

let failures = 0;
let passes = 0;
function check(label: string, ok: boolean, detail = '') {
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? '✅' : '❌'} ${label}${!ok && detail ? ` — ${detail}` : ''}`);
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof ApiRequestError) return e.status;
    throw e;
  }
}

async function main() {
  const [poolId, clientId, apiUrl] = await Promise.all([
    param('/kittennote/sandbox/cognito/user-pool-id'),
    param('/kittennote/sandbox/cognito/mcp-client-id'),
    param('/kittennote/sandbox/api/url'),
  ]);

  const signIn = async (username: string, email: string) => {
    const res = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: poolId,
        ClientId: clientId,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: { USERNAME: username, PASSWORD: keychain(email) },
      }),
    );
    const token = res.AuthenticationResult?.IdToken;
    if (!token) throw new Error(`No ID token for ${username} (challenge: ${res.ChallengeName})`);
    return new KittenNoteClient({ baseUrl: apiUrl.replace(/\/+$/, ''), getToken: () => token });
  };

  const alice = await signIn('knsmoke', 'knsmoke@nakomis.com');
  const mum = await signIn('sandboxmum', 'sandboxmum@nakomis.com');

  // Profiles are upserted on first call; shares by email need it.
  const aliceMe = await alice.me();
  const mumMe = await mum.me();
  check('GET /me returns the caller', aliceMe.email === 'knsmoke@nakomis.com');
  check('second user signs in', mumMe.email === 'sandboxmum@nakomis.com');

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const nb = await alice.createNotebook({ name: `smoke-${stamp}` });
  check('create notebook', nb.role === 'owner');

  // Private by default: the other user cannot see it and gets 404, not 403.
  check('unshared notebook is 404 for another user', (await status(mum.listNotes(nb.id))) === 404);

  const note = await alice.createNote(nb.id, {
    title: 'Chi and Tau',
    doc: docFromPlainText('Kappa loves radiators, like his mum.\nsecond line'),
    tags: ['cats', 'smoke'],
  });
  check('create note', note.version === 1 && note.plainText.includes('radiators'));
  check('unshared note is 404 for another user', (await status(mum.getNote(note.id))) === 404);

  // Idempotent create with a client id.
  const clientNoteId = note.id; // reuse server id shape for a second create via explicit id
  const again = await alice.createNote(nb.id, {
    id: clientNoteId,
    title: 'ignored',
    doc: docFromPlainText('x'),
  });
  check(
    'create with an existing id is idempotent',
    again.id === note.id && again.title === 'Chi and Tau',
  );

  // Edit, then a stale edit → conflict copy.
  const edited = await alice.updateNote(note.id, { baseVersion: 1, title: 'Chi and Tau (edited)' });
  check('update bumps version', edited.note.version === 2 && !edited.conflictCopy);
  const stale = await alice.updateNote(note.id, { baseVersion: 1, title: 'stale edit' });
  check(
    'stale baseVersion makes a conflict copy and leaves the original',
    !!stale.conflictCopy &&
      stale.note.title === 'Chi and Tau (edited)' &&
      stale.conflictCopy.title.includes('conflict copy'),
  );

  // Search.
  const hits = await alice.search('radiators');
  check(
    'search finds a word in the body',
    hits.some((h) => h.id === note.id),
  );
  check(
    'search does not leak to other users',
    !(await mum.search('radiators')).some((h) => h.id === note.id),
  );

  // Attachments: presign → PUT (S3 checks the SHA-256) → confirm → presigned GET.
  const bytes = new TextEncoder().encode(`smoke attachment ${stamp}`);
  const sha = await sha256Hex(bytes);
  check(
    'attachment GET before confirm is 404',
    (await status(alice.attachmentUrl(note.id, sha))) === 404,
  );
  const withAtt = await alice.uploadAttachment(note.id, bytes, sha, {
    mime: 'text/plain',
    filename: 'smoke.txt',
  });
  check('attachment confirmed on the note', !!withAtt.attachments[sha]);
  const getUrl = await alice.attachmentUrl(note.id, sha);
  const fetched = await fetch(getUrl);
  check(
    'presigned GET returns the bytes',
    fetched.ok && (await fetched.text()) === `smoke attachment ${stamp}`,
  );

  // A presigned PUT with the wrong bytes must be rejected by S3's checksum.
  const evilSha = await sha256Hex(new TextEncoder().encode('different'));
  const presign = await alice.attachmentUploadUrl(note.id, {
    sha256: evilSha,
    mime: 'text/plain',
    size: 9,
  });
  const evil = await fetch(presign.url, {
    method: 'PUT',
    headers: presign.headers,
    body: 'tampered!',
  });
  check('S3 rejects bytes that do not match the claimed SHA-256', !evil.ok);

  // Sync: initial pull for mum has nothing from alice.
  const mumSync0 = await mum.sync();
  check(
    'sync does not include unshared notebooks',
    !mumSync0.notebooks.some((n) => n.id === nb.id),
  );

  // Share read-only.
  const share = await alice.putShare(nb.id, { email: 'sandboxmum@nakomis.com', role: 'read' });
  check('share by email', share.role === 'read' && share.userId === mumMe.id);
  const mumNote = await mum.getNote(note.id);
  check('read share can read', mumNote.title === 'Chi and Tau (edited)');
  check(
    'read share cannot write (403)',
    (await status(mum.updateNote(note.id, { baseVersion: mumNote.version, title: 'nope' }))) ===
      403,
  );
  check(
    'grantee cannot manage shares (403 or 404)',
    [403, 404].includes(await status(mum.listShares(nb.id))),
  );

  // Newly shared notebook appears in sync from seq 0, with its notes.
  const mumSync1 = await mum.sync(mumSync0.cursor);
  check(
    'shared notebook appears in sync',
    mumSync1.notebooks.some((n) => n.id === nb.id && n.role === 'read'),
  );
  check(
    'its notes arrive from the start',
    mumSync1.notes.some((n) => n.id === note.id),
  );

  // Upgrade to write; mum edits; alice syncs the change.
  await alice.putShare(nb.id, { email: 'sandboxmum@nakomis.com', role: 'write' });
  const aliceSync0 = await alice.sync();
  const mumEdit = await mum.updateNote(note.id, {
    baseVersion: (await mum.getNote(note.id)).version,
    title: 'Edited by Mum',
  });
  check('write share can edit', mumEdit.note.title === 'Edited by Mum');
  const aliceSync1 = await alice.sync(aliceSync0.cursor);
  check(
    "owner's sync receives the grantee's edit",
    aliceSync1.notes.some((n) => n.id === note.id && n.title === 'Edited by Mum'),
  );

  // Revoke: notebook disappears from mum's sync and the note is 404 again.
  await alice.deleteShare(nb.id, mumMe.id);
  const mumSync2 = await mum.sync(mumSync1.cursor);
  check('revoked share disappears from sync', !mumSync2.notebooks.some((n) => n.id === nb.id));
  check('revoked note is 404', (await status(mum.getNote(note.id))) === 404);

  // Trash → restore → trash → purge.
  check('purge outside trash is refused', (await status(alice.purgeNote(note.id))) >= 400);
  await alice.trashNote(note.id);
  check(
    'trashed note listed in trash',
    (await alice.listTrash()).some((n) => n.id === note.id),
  );
  await alice.restoreNote(note.id);
  check('restore', !(await alice.listTrash()).some((n) => n.id === note.id));

  // Tags.
  const tags = await alice.listTags();
  check(
    'tags listed',
    tags.some((t) => t.name === 'cats'),
  );

  check(
    'notebook with live notes cannot be deleted (409)',
    (await status(alice.deleteNotebook(nb.id))) === 409,
  );

  // Clean up: trash + purge every note, then delete the notebook.
  const notes = await alice.listNotes(nb.id);
  for (const n of notes) {
    await alice.trashNote(n.id);
    await alice.purgeNote(n.id);
  }
  await alice.deleteNotebook(nb.id);
  check('notebook deleted', !(await alice.listNotebooks()).some((n) => n.id === nb.id));

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('Smoke test crashed:', e);
  process.exit(2);
});
