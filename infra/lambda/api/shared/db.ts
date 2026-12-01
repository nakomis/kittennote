/**
 * DynamoDB and S3 access shared by every handler: clients, key builders, the seq allocator and a
 * few paging helpers. See docs/data-model.md for the single-table design.
 *
 * Every expression uses ExpressionAttributeNames placeholders (`#name`) — `name`, `role`, `seq`,
 * `version`, `deleted` and `size` are all DynamoDB reserved words, and a placeholder-only rule is
 * easier to keep than a list. test/reserved-words.test.ts scans the handler source for bare names.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DynamoDBDocumentClient,
  QueryCommand,
  type QueryCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { isConditionFailure, notFound } from './errors';

export const TABLE = process.env.TABLE_NAME ?? '';
export const BUCKET = process.env.BUCKET_NAME ?? '';

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

// Presigned PUTs carry the caller's own ChecksumSHA256; stop the SDK adding a CRC32 of its own.
export const s3 = new S3Client({
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

export const GSI1 = 'gsi1';
export const GSI2 = 'gsi2';

export const keys = {
  user: (sub: string) => ({ pk: `USER#${sub}`, sk: 'PROFILE' }),
  access: (sub: string, notebookId: string) => ({
    pk: `USER#${sub}`,
    sk: `NBACCESS#${notebookId}`,
  }),
  meta: (notebookId: string) => ({ pk: `NB#${notebookId}`, sk: 'META' }),
  share: (notebookId: string, sub: string) => ({ pk: `NB#${notebookId}`, sk: `SHARE#${sub}` }),
  note: (notebookId: string, noteId: string) => ({
    pk: `NB#${notebookId}`,
    sk: `NOTE#${noteId}`,
  }),
};

/** gsi2sk: the seq zero-padded to 12 digits so string order is numeric order. */
export function padSeq(seq: number): string {
  return String(seq).padStart(12, '0');
}

/**
 * Allocates the next change sequence number for a notebook: `ADD seq 1` on its META row. A
 * notebook that doesn't exist or has been deleted answers 404, so nothing can be written into it.
 */
export async function nextSeq(notebookId: string): Promise<number> {
  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: keys.meta(notebookId),
        UpdateExpression: 'ADD #seq :one',
        ConditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#deleted)',
        ExpressionAttributeNames: { '#seq': 'seq', '#pk': 'pk', '#deleted': 'deleted' },
        ExpressionAttributeValues: { ':one': 1 },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return Number(res.Attributes?.seq);
  } catch (err) {
    if (isConditionFailure(err)) throw notFound('Notebook not found');
    throw err;
  }
}

/** Server clock for `writtenAt` — never a client-supplied (e.g. imported) timestamp. */
export function nowIso(): string {
  return new Date().toISOString();
}

/** How many overwritten seqs a row remembers (see lineage). */
export const LINEAGE_MAX = 50;

/**
 * The `supersedes` list for a row about to overwrite `prev` at the same key: prev's own list plus
 * prev's seq, capped. Sync uses it to tell a seq that was overwritten (gone for good, harmless)
 * from one whose write is still in flight (docs/data-model.md § Sync gaps).
 */
export function lineage(prev?: { seq?: number; supersedes?: number[] }): number[] | undefined {
  if (!prev || prev.seq === undefined) return prev?.supersedes;
  return [...(prev.supersedes ?? []), prev.seq].slice(-LINEAGE_MAX);
}

/** Runs a Query to exhaustion (or until `max` items), following LastEvaluatedKey. */
export async function queryAll<T = Record<string, unknown>>(
  input: Omit<QueryCommandInput, 'TableName'>,
  max = Number.POSITIVE_INFINITY,
): Promise<T[]> {
  const items: T[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(new QueryCommand({ ...input, TableName: TABLE, ExclusiveStartKey }));
    items.push(...((res.Items ?? []) as T[]));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey && items.length < max);
  return items.slice(0, max);
}

/** BatchGet in chunks of 100, retrying unprocessed keys. */
export async function batchGet<T = Record<string, unknown>>(
  keyList: Record<string, unknown>[],
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < keyList.length; i += 100) {
    let pending: Record<string, unknown>[] | undefined = keyList.slice(i, i + 100);
    for (let attempt = 0; pending && pending.length > 0 && attempt < 5; attempt++) {
      const res = await ddb.send(
        new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: pending } } }),
      );
      out.push(...((res.Responses?.[TABLE] ?? []) as T[]));
      pending = res.UnprocessedKeys?.[TABLE]?.Keys as Record<string, unknown>[] | undefined;
    }
  }
  return out;
}

/** BatchWrite deletes in chunks of 25, retrying unprocessed items. */
export async function batchDelete(keyList: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < keyList.length; i += 25) {
    let pending: { DeleteRequest: { Key: Record<string, unknown> } }[] | undefined = keyList
      .slice(i, i + 25)
      .map((Key) => ({ DeleteRequest: { Key } }));
    for (let attempt = 0; pending && pending.length > 0 && attempt < 5; attempt++) {
      const res = await ddb.send(new BatchWriteCommand({ RequestItems: { [TABLE]: pending } }));
      pending = res.UnprocessedItems?.[TABLE] as typeof pending;
    }
  }
}

export interface BuiltUpdate {
  UpdateExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, unknown>;
}

/**
 * Builds a SET/REMOVE update expression from plain field names, always through placeholders
 * (`#title = :title`). Undefined values in `set` are ignored. Field names must be identifiers.
 */
export function buildUpdate(set: Record<string, unknown>, remove: string[] = []): BuiltUpdate {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  for (const [field, value] of Object.entries(set)) {
    if (value === undefined) continue;
    assertIdentifier(field);
    names[`#${field}`] = field;
    values[`:${field}`] = value;
    sets.push(`#${field} = :${field}`);
  }
  const removes = remove.map((field) => {
    assertIdentifier(field);
    names[`#${field}`] = field;
    return `#${field}`;
  });
  const parts: string[] = [];
  if (sets.length > 0) parts.push(`SET ${sets.join(', ')}`);
  if (removes.length > 0) parts.push(`REMOVE ${removes.join(', ')}`);
  return {
    UpdateExpression: parts.join(' '),
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}

function assertIdentifier(field: string): void {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(field)) throw new Error(`Bad attribute name: ${field}`);
}
