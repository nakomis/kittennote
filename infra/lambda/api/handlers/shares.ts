import { GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Share, ShareRole } from '@kittennote/core/model';
import { resolveNotebook } from '../shared/access';
import { ddb, keys, queryAll, TABLE } from '../shared/db';
import { badRequest, forbidden, HttpError, notFound } from '../shared/errors';
import { type ApiRequest, type ApiResponse, noContent, ok } from '../shared/http';
import { findUserByEmail } from '../shared/users';
import * as v from '../shared/validate';

interface ShareItem {
  pk: string;
  sk: string;
  email: string;
  role: ShareRole;
  createdAt: string;
}

function toShare(notebookId: string, item: ShareItem): Share {
  return {
    notebookId,
    userId: item.sk.slice('SHARE#'.length),
    email: item.email,
    role: item.role,
    createdAt: item.createdAt,
  };
}

/** GET /notebooks/{id}/shares — owner. */
export async function listShares(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id, 'owner');
  const items = await queryAll<ShareItem>({
    KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :prefix)',
    ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
    ExpressionAttributeValues: { ':pk': `NB#${access.notebookId}`, ':prefix': 'SHARE#' },
  });
  return ok({ items: items.map((item) => toShare(access.notebookId, item)) });
}

/**
 * PUT /notebooks/{id}/shares — owner. Creates a share or changes its role: the SHARE# row and the
 * grantee's NBACCESS# row in one transaction.
 */
export async function putShare(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id, 'owner');
  const body = v.asObject(req.body);
  const email = v.requiredString(body, 'email', 320).trim();
  const role = body.role;
  if (role !== 'read' && role !== 'write') throw badRequest('role must be "read" or "write"');
  if (!email.includes('@')) throw badRequest('email must be an email address');

  const user = await findUserByEmail(email);
  if (!user) {
    throw new HttpError(
      404,
      'unknown_user',
      'No KittenNote user has that email — they must sign in once first',
    );
  }
  if (user.id === req.caller.userId || user.id === access.meta.ownerId) {
    throw badRequest("You can't share a notebook with yourself");
  }

  const existing = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: keys.share(access.notebookId, user.id) }),
  );
  const createdAt = (existing.Item?.createdAt as string | undefined) ?? new Date().toISOString();
  const item: ShareItem = {
    ...keys.share(access.notebookId, user.id),
    email: user.email,
    role,
    createdAt,
  };
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: TABLE, Item: item } },
        {
          Put: {
            TableName: TABLE,
            Item: { ...keys.access(user.id, access.notebookId), role, createdAt },
          },
        },
      ],
    }),
  );
  return ok(toShare(access.notebookId, item));
}

/** DELETE /notebooks/{id}/shares/{userId} — the owner, or the grantee leaving. */
export async function deleteShare(req: ApiRequest): Promise<ApiResponse> {
  const access = await resolveNotebook(req.caller, req.params.id);
  const userId = req.params.userId;
  if (access.role !== 'owner' && userId !== req.caller.userId) throw forbidden();

  const existing = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: keys.share(access.notebookId, userId) }),
  );
  if (!existing.Item) throw notFound('Share not found');

  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        { Delete: { TableName: TABLE, Key: keys.share(access.notebookId, userId) } },
        { Delete: { TableName: TABLE, Key: keys.access(userId, access.notebookId) } },
      ],
    }),
  );
  return noContent();
}
