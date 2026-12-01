/** User profiles: upserted from the ID token on a user's first call, looked up by email for shares. */

import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { User } from '@kittennote/core/model';
import type { Caller } from './access';
import { ddb, GSI1, keys, TABLE } from './db';

export interface UserItem {
  pk: string;
  sk: string;
  gsi1pk: string;
  gsi1sk: string;
  email: string;
  displayName?: string;
  createdAt: string;
}

/** sub → email already known to be stored, so warm invocations skip the read. */
const known = new Map<string, string>();

/** For tests. */
export function forgetKnownUsers(): void {
  known.clear();
}

export function toUser(sub: string, item: Pick<UserItem, 'email' | 'displayName'>): User {
  const user: User = { id: sub, email: item.email };
  if (item.displayName) user.displayName = item.displayName;
  return user;
}

/**
 * Makes sure USER#{sub}/PROFILE exists and carries the token's current email, so shares by email
 * can find this user. Returns the stored profile.
 */
export async function ensureUser(caller: Caller): Promise<User> {
  const email = caller.email.toLowerCase();
  if (known.get(caller.userId) === email) return { id: caller.userId, email: caller.email };

  const res = await ddb.send(new GetCommand({ TableName: TABLE, Key: keys.user(caller.userId) }));
  const existing = res.Item as UserItem | undefined;
  if (existing && (existing.email === caller.email || !caller.email)) {
    known.set(caller.userId, existing.email.toLowerCase());
    return toUser(caller.userId, existing);
  }
  if (!caller.email) return { id: caller.userId, email: '' };

  const item: UserItem = {
    ...keys.user(caller.userId),
    gsi1pk: `EMAIL#${email}`,
    gsi1sk: 'USER',
    email: caller.email,
    displayName: existing?.displayName,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  };
  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  known.set(caller.userId, email);
  return toUser(caller.userId, item);
}

/** The user with this email (case-insensitive), if they have ever signed in. */
export async function findUserByEmail(email: string): Promise<(User & { id: string }) | undefined> {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: GSI1,
      KeyConditionExpression: '#gsi1pk = :pk AND #gsi1sk = :sk',
      ExpressionAttributeNames: { '#gsi1pk': 'gsi1pk', '#gsi1sk': 'gsi1sk' },
      ExpressionAttributeValues: { ':pk': `EMAIL#${email.trim().toLowerCase()}`, ':sk': 'USER' },
      Limit: 1,
    }),
  );
  const item = res.Items?.[0] as UserItem | undefined;
  if (!item) return undefined;
  return toUser(item.pk.slice('USER#'.length), item);
}
