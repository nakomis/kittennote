/**
 * The API's internal router. API Gateway sends every authorised request here through a proxy
 * route; this matches method + path against the table in docs/api.md, builds the caller from the
 * JWT claims, and turns thrown HttpErrors into `{ error, message }` responses.
 */
import type {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { confirmAttachment, getAttachment, uploadUrl } from './handlers/attachments';
import { getMe } from './handlers/me';
import {
  createNotebook,
  deleteNotebook,
  listNotebooks,
  renameNotebook,
} from './handlers/notebooks';
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  listTrash,
  moveNote,
  restoreNote,
  updateNote,
} from './handlers/notes';
import { search } from './handlers/search';
import { deleteShare, listShares, putShare } from './handlers/shares';
import { sync } from './handlers/sync';
import { listTags, renameTag } from './handlers/tags';
import type { Caller } from './shared/access';
import { badRequest, HttpError } from './shared/errors';
import type { ApiResponse, RouteHandler } from './shared/http';
import { ensureUser } from './shared/users';

interface Route {
  method: string;
  pattern: RegExp;
  params: string[];
  handler: RouteHandler;
}

function route(method: string, path: string, handler: RouteHandler): Route {
  const params: string[] = [];
  const source = path.replace(/\{(\w+)\}/g, (_, name: string) => {
    params.push(name);
    return '([^/]+)';
  });
  return { method, pattern: new RegExp(`^${source}/?$`), params, handler };
}

export const ROUTES: Route[] = [
  route('GET', '/me', getMe),
  route('GET', '/notebooks', listNotebooks),
  route('POST', '/notebooks', createNotebook),
  route('PATCH', '/notebooks/{id}', renameNotebook),
  route('DELETE', '/notebooks/{id}', deleteNotebook),
  route('GET', '/notebooks/{id}/notes', listNotes),
  route('POST', '/notebooks/{id}/notes', createNote),
  route('GET', '/notebooks/{id}/shares', listShares),
  route('PUT', '/notebooks/{id}/shares', putShare),
  route('DELETE', '/notebooks/{id}/shares/{userId}', deleteShare),
  route('GET', '/notes/{id}', getNote),
  route('PUT', '/notes/{id}', updateNote),
  route('DELETE', '/notes/{id}', deleteNote),
  route('POST', '/notes/{id}/restore', restoreNote),
  route('POST', '/notes/{id}/move', moveNote),
  route('POST', '/notes/{id}/attachments/upload-url', uploadUrl),
  route('POST', '/notes/{id}/attachments', confirmAttachment),
  route('GET', '/notes/{id}/attachments/{sha256}', getAttachment),
  route('GET', '/trash', listTrash),
  route('GET', '/tags', listTags),
  route('POST', '/tags/rename', renameTag),
  route('GET', '/search', search),
  route('GET', '/sync', sync),
];

const JSON_HEADERS = { 'content-type': 'application/json' };

function respond(res: ApiResponse): APIGatewayProxyStructuredResultV2 {
  if (res.body === undefined) return { statusCode: res.status };
  return { statusCode: res.status, headers: JSON_HEADERS, body: JSON.stringify(res.body) };
}

function errorResponse(status: number, error: string, message: string) {
  return respond({ status, body: { error, message } });
}

function parseBody(event: APIGatewayProxyEventV2WithJWTAuthorizer): unknown {
  if (!event.body) return undefined;
  const text = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest('Request body is not valid JSON');
  }
}

export async function handle(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyStructuredResultV2> {
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  const sub = typeof claims.sub === 'string' ? claims.sub : undefined;
  if (!sub) return errorResponse(401, 'unauthorised', 'No caller identity');
  const caller: Caller = {
    userId: sub,
    email: typeof claims.email === 'string' ? claims.email : '',
  };

  const method = event.requestContext.http?.method ?? 'GET';
  const path = event.rawPath ?? '/';

  try {
    let matched: { route: Route; values: string[] } | undefined;
    for (const r of ROUTES) {
      if (r.method !== method) continue;
      const m = r.pattern.exec(path);
      if (m) {
        matched = { route: r, values: m.slice(1) };
        break;
      }
    }
    if (!matched) return errorResponse(404, 'not_found', `No route for ${method} ${path}`);

    const params: Record<string, string> = {};
    for (const [i, name] of matched.route.params.entries()) {
      try {
        params[name] = decodeURIComponent(matched.values[i]);
      } catch {
        return errorResponse(404, 'not_found', `No route for ${method} ${path}`);
      }
    }

    await ensureUser(caller);
    const res = await matched.route.handler({
      caller,
      method,
      path,
      params,
      query: event.queryStringParameters ?? {},
      body: parseBody(event),
    });
    return respond(res);
  } catch (err) {
    if (err instanceof HttpError) return errorResponse(err.status, err.code, err.message);
    console.error('Unhandled error', err);
    return errorResponse(500, 'internal', 'Something went wrong');
  }
}
