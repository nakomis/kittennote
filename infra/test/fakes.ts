/**
 * A small in-memory DynamoDB (and S3) behind aws-sdk-client-mock, understanding exactly the
 * expression shapes the API uses. Handler tests then run real flows — create, write, sync —
 * rather than hand-scripted responses.
 *
 * It is strict about one thing on purpose: every attribute in an expression must be a `#name`
 * placeholder. A bare attribute name throws, so a reserved-word slip fails tests as well as the
 * source scan in reserved-words.test.ts.
 */
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

type Item = Record<string, unknown>;
type Names = Record<string, string> | undefined;
type Values = Record<string, unknown> | undefined;

const FUNCTIONS = new Set(['attribute_exists', 'attribute_not_exists', 'begins_with']);
const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'SET', 'REMOVE', 'ADD']);

/** Throws when an expression names an attribute without a # placeholder. */
export function assertPlaceholdersOnly(expression: string): void {
  const stripped = expression.replace(/[#:][A-Za-z0-9_]+/g, ' ');
  for (const word of stripped.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    if (!FUNCTIONS.has(word) && !KEYWORDS.has(word)) {
      throw new Error(`Bare attribute name "${word}" in expression: ${expression}`);
    }
  }
}

function conditionFailed(): Error {
  const err = new Error('The conditional request failed');
  err.name = 'ConditionalCheckFailedException';
  return err;
}

function resolvePath(path: string, names: Names): string[] {
  return path.split('.').map((part) => {
    const name = names?.[part];
    if (!name) throw new Error(`Unknown name placeholder ${part}`);
    return name;
  });
}

function getPath(item: Item | undefined, path: string[]): unknown {
  let cur: unknown = item;
  for (const p of path) cur = (cur as Item | undefined)?.[p];
  return cur;
}

function value(token: string, values: Values): unknown {
  if (!(token in (values ?? {}))) throw new Error(`Unknown value placeholder ${token}`);
  return values?.[token];
}

function evalAtom(atom: string, item: Item | undefined, names: Names, values: Values): boolean {
  const a = atom.trim();
  let m = /^attribute_exists\((#[\w]+)\)$/.exec(a);
  if (m) return getPath(item, resolvePath(m[1], names)) !== undefined;
  m = /^attribute_not_exists\((#[\w]+)\)$/.exec(a);
  if (m) return getPath(item, resolvePath(m[1], names)) === undefined;
  m = /^(#[\w]+)\s*=\s*(:[\w]+)$/.exec(a);
  if (m) return getPath(item, resolvePath(m[1], names)) === value(m[2], values);
  throw new Error(`Fake cannot evaluate condition: ${a}`);
}

export function evalCondition(
  expression: string | undefined,
  item: Item | undefined,
  names: Names,
  values: Values,
): boolean {
  if (!expression) return true;
  assertPlaceholdersOnly(expression);
  return expression
    .split(/\s+OR\s+/)
    .some((conj) => conj.split(/\s+AND\s+/).every((atom) => evalAtom(atom, item, names, values)));
}

function applyUpdate(item: Item, expression: string, names: Names, values: Values): void {
  assertPlaceholdersOnly(expression);
  const clauses = expression.split(/\s*(?=\b(?:SET|REMOVE|ADD)\b)/).filter(Boolean);
  for (const clause of clauses) {
    const [, keyword, rest] = /^(SET|REMOVE|ADD)\s+([\s\S]*)$/.exec(clause.trim()) ?? [];
    for (const part of rest.split(',').map((s) => s.trim())) {
      if (keyword === 'SET') {
        const [lhs, rhs] = part.split('=').map((s) => s.trim());
        const path = resolvePath(lhs, names);
        let target = item;
        for (const p of path.slice(0, -1)) target = target[p] as Item;
        target[path[path.length - 1]] = structuredClone(value(rhs, values));
      } else if (keyword === 'REMOVE') {
        const path = resolvePath(part, names);
        let target = item;
        for (const p of path.slice(0, -1)) target = target[p] as Item;
        delete target[path[path.length - 1]];
      } else {
        const [lhs, rhs] = part.split(/\s+/);
        const [field] = resolvePath(lhs, names);
        item[field] = ((item[field] as number | undefined) ?? 0) + (value(rhs, values) as number);
      }
    }
  }
}

export class FakeTable {
  readonly items = new Map<string, Item>();

  private static id(key: Item): string {
    return `${key.pk}|${key.sk}`;
  }

  get(key: Item): Item | undefined {
    const item = this.items.get(FakeTable.id(key));
    return item ? structuredClone(item) : undefined;
  }

  put(item: Item): void {
    this.items.set(FakeTable.id(item), structuredClone(item));
  }

  delete(key: Item): void {
    this.items.delete(FakeTable.id(key));
  }

  all(): Item[] {
    return [...this.items.values()].map((i) => structuredClone(i));
  }

  query(input: {
    IndexName?: string;
    KeyConditionExpression?: string;
    ExpressionAttributeNames?: Names;
    ExpressionAttributeValues?: Values;
    Limit?: number;
    ExclusiveStartKey?: Item;
    ScanIndexForward?: boolean;
    ProjectionExpression?: string;
  }): { Items: Item[]; LastEvaluatedKey?: Item } {
    const kce = input.KeyConditionExpression ?? '';
    assertPlaceholdersOnly(kce);
    if (input.ProjectionExpression) assertPlaceholdersOnly(input.ProjectionExpression);
    const prefix = input.IndexName ?? '';
    const pkName = prefix ? `${prefix}pk` : 'pk';
    const skName = prefix ? `${prefix}sk` : 'sk';
    const vals = input.ExpressionAttributeValues ?? {};
    let matches = this.all().filter((i) => i[pkName] === vals[':pk'] && i[skName] !== undefined);
    if (/begins_with/.test(kce)) {
      matches = matches.filter((i) => String(i[skName]).startsWith(String(vals[':prefix'])));
    } else if (/= :sk/.test(kce)) {
      matches = matches.filter((i) => i[skName] === vals[':sk']);
    } else if (/> :from/.test(kce)) {
      matches = matches.filter((i) => String(i[skName]) > String(vals[':from']));
    }
    matches.sort((a, b) => String(a[skName]).localeCompare(String(b[skName])));
    if (input.ScanIndexForward === false) matches.reverse();
    if (input.ExclusiveStartKey) {
      const after = FakeTable.id(input.ExclusiveStartKey);
      const idx = matches.findIndex((i) => FakeTable.id(i) === after);
      matches = matches.slice(idx + 1);
    }
    if (input.Limit !== undefined && matches.length > input.Limit) {
      const page = matches.slice(0, input.Limit);
      const last = page[page.length - 1];
      return { Items: page, LastEvaluatedKey: { pk: last.pk, sk: last.sk } };
    }
    return { Items: matches };
  }
}

/** Installs the fakes. Call in beforeEach; returns the stores to seed and inspect. */
export function installFakes() {
  const table = new FakeTable();
  const objects = new Map<string, string>();
  const ddbMock = mockClient(DynamoDBDocumentClient);
  const s3Mock = mockClient(S3Client);

  ddbMock.on(GetCommand).callsFake((input) => ({ Item: table.get(input.Key) }));

  ddbMock.on(PutCommand).callsFake((input) => {
    const existing = table.get(input.Item);
    if (
      !evalCondition(
        input.ConditionExpression,
        existing,
        input.ExpressionAttributeNames,
        input.ExpressionAttributeValues,
      )
    ) {
      throw conditionFailed();
    }
    table.put(input.Item);
    return {};
  });

  ddbMock.on(DeleteCommand).callsFake((input) => {
    table.delete(input.Key);
    return {};
  });

  ddbMock.on(UpdateCommand).callsFake((input) => {
    const existing = table.get(input.Key);
    if (
      !evalCondition(
        input.ConditionExpression,
        existing,
        input.ExpressionAttributeNames,
        input.ExpressionAttributeValues,
      )
    ) {
      throw conditionFailed();
    }
    const item = existing ?? { ...input.Key };
    applyUpdate(
      item,
      input.UpdateExpression,
      input.ExpressionAttributeNames,
      input.ExpressionAttributeValues,
    );
    table.put(item);
    return { Attributes: structuredClone(item) };
  });

  ddbMock.on(QueryCommand).callsFake((input) => table.query(input));

  ddbMock.on(BatchGetCommand).callsFake((input) => {
    const out: Record<string, Item[]> = {};
    for (const [name, req] of Object.entries(input.RequestItems ?? {})) {
      out[name] = ((req as { Keys: Item[] }).Keys ?? [])
        .map((k) => table.get(k))
        .filter((i): i is Item => i !== undefined);
    }
    return { Responses: out };
  });

  ddbMock.on(BatchWriteCommand).callsFake((input) => {
    for (const reqs of Object.values(input.RequestItems ?? {})) {
      for (const r of reqs as { DeleteRequest?: { Key: Item }; PutRequest?: { Item: Item } }[]) {
        if (r.DeleteRequest) table.delete(r.DeleteRequest.Key);
        if (r.PutRequest) table.put(r.PutRequest.Item);
      }
    }
    return {};
  });

  ddbMock.on(TransactWriteCommand).callsFake((input) => {
    const ops = input.TransactItems ?? [];
    const reasons = ops.map((op: Record<string, Item & Record<string, unknown>>) => {
      const spec = (op.Put ?? op.Delete ?? op.Update ?? op.ConditionCheck) as {
        Item?: Item;
        Key?: Item;
        ConditionExpression?: string;
        ExpressionAttributeNames?: Names;
        ExpressionAttributeValues?: Values;
      };
      const existing = table.get(spec.Item ?? (spec.Key as Item));
      const ok = evalCondition(
        spec.ConditionExpression,
        existing,
        spec.ExpressionAttributeNames,
        spec.ExpressionAttributeValues,
      );
      return { Code: ok ? 'None' : 'ConditionalCheckFailed' };
    });
    if (reasons.some((r: { Code: string }) => r.Code !== 'None')) {
      const err = new Error('Transaction cancelled') as Error & { CancellationReasons: unknown };
      err.name = 'TransactionCanceledException';
      err.CancellationReasons = reasons;
      throw err;
    }
    for (const op of ops) {
      if (op.Put) table.put(op.Put.Item as Item);
      if (op.Delete) table.delete(op.Delete.Key as Item);
    }
    return {};
  });

  s3Mock.on(HeadObjectCommand).callsFake((input) => {
    const body = objects.get(input.Key);
    if (body === undefined) {
      const err = new Error('NotFound') as Error & { $metadata: unknown };
      err.name = 'NotFound';
      err.$metadata = { httpStatusCode: 404 };
      throw err;
    }
    return { ContentLength: Buffer.byteLength(body) };
  });
  s3Mock.on(PutObjectCommand).callsFake((input) => {
    objects.set(input.Key, String(input.Body));
    return {};
  });
  s3Mock.on(GetObjectCommand).callsFake((input) => {
    const body = objects.get(input.Key);
    return { Body: { transformToString: async () => body } };
  });

  return { table, objects, ddbMock, s3Mock };
}
