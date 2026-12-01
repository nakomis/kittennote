import type { Doc } from '@kittennote/core/model';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { handle } from '../lambda/api/router';

export const ALICE = { sub: 'alice-sub', email: 'alice@example.com' };
export const BOB = { sub: 'bob-sub', email: 'bob@example.com' };
export const CAROL = { sub: 'carol-sub', email: 'carol@example.com' };

export interface Who {
  sub: string;
  email: string;
}

export function event(
  who: Who | null,
  method: string,
  path: string,
  options: { body?: unknown; query?: Record<string, string> } = {},
): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    rawPath: path,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    isBase64Encoded: false,
    queryStringParameters: options.query,
    requestContext: {
      http: { method },
      authorizer: who ? { jwt: { claims: { sub: who.sub, email: who.email } } } : {},
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

export interface CallResult {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: test convenience
  body: any;
}

export async function call(
  who: Who | null,
  method: string,
  path: string,
  options: { body?: unknown; query?: Record<string, string> } = {},
): Promise<CallResult> {
  const res = await handle(event(who, method, path, options));
  return {
    status: res.statusCode ?? 0,
    body: res.body ? JSON.parse(res.body) : undefined,
  };
}

export function textDoc(text: string): Doc {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

/** Signs in (profile upsert), creates a notebook and returns its id. */
export async function makeNotebook(who: Who, name = 'Notebook'): Promise<string> {
  const res = await call(who, 'POST', '/notebooks', { body: { name } });
  if (res.status !== 201) throw new Error(`create notebook failed: ${JSON.stringify(res.body)}`);
  return res.body.id;
}

export async function makeNote(
  who: Who,
  notebookId: string,
  body: Record<string, unknown> = {},
): Promise<CallResult['body']> {
  const res = await call(who, 'POST', `/notebooks/${notebookId}/notes`, {
    body: { title: 'A note', doc: textDoc('Hello world'), ...body },
  });
  if (res.status !== 201) throw new Error(`create note failed: ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function share(
  owner: Who,
  notebookId: string,
  grantee: Who,
  role: 'read' | 'write',
): Promise<void> {
  // The grantee must have signed in once for their profile to exist.
  await call(grantee, 'GET', '/me');
  const res = await call(owner, 'PUT', `/notebooks/${notebookId}/shares`, {
    body: { email: grantee.email, role },
  });
  if (res.status !== 200) throw new Error(`share failed: ${JSON.stringify(res.body)}`);
}
