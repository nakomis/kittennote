/**
 * Guards docs/data-model.md's rule: every DynamoDB expression names attributes only through
 * ExpressionAttributeNames placeholders. `name`, `role`, `seq`, `version`, `deleted`, `size`,
 * `status`… are reserved words, and a bare one fails only at runtime, in production.
 *
 * Scans every expression string literal in the handler source. Dynamic expressions go through
 * buildUpdate()/summaryProjection(), which are tested below to emit placeholders only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildUpdate } from '../lambda/api/shared/db';
import { summaryProjection } from '../lambda/api/shared/notes';
import { assertPlaceholdersOnly } from './fakes';

const EXPRESSION_LITERAL =
  /(KeyConditionExpression|ConditionExpression|UpdateExpression|FilterExpression|ProjectionExpression)\s*:\s*(['"`])((?:\\.|(?!\2)[\s\S])*)\2/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

/** Every `XExpression: '...'` literal in a source string, with `${…}` interpolations removed. */
function expressionLiterals(source: string): { kind: string; text: string }[] {
  return [...source.matchAll(EXPRESSION_LITERAL)].map((m) => ({
    kind: m[1],
    text: m[3].replace(/\$\{[^}]*\}/g, ' '),
  }));
}

describe('reserved words', () => {
  const lambdaDir = path.join(__dirname, '../lambda');
  const files = sourceFiles(lambdaDir);

  test('finds the handler source', () => {
    expect(files.length).toBeGreaterThan(5);
    const total = files.reduce(
      (n, f) => n + expressionLiterals(fs.readFileSync(f, 'utf8')).length,
      0,
    );
    expect(total).toBeGreaterThan(20);
  });

  test.each(files.map((f) => [path.relative(lambdaDir, f), f]))(
    '%s uses placeholders in every expression',
    (_rel, file) => {
      for (const { kind, text } of expressionLiterals(fs.readFileSync(file, 'utf8'))) {
        expect(() => {
          try {
            assertPlaceholdersOnly(text);
          } catch (err) {
            throw new Error(`${kind}: ${(err as Error).message}`);
          }
        }).not.toThrow();
      }
    },
  );

  test('the scanner catches a bare reserved word', () => {
    const bad = "UpdateExpression: 'SET name = :name, #seq = :seq',";
    const [found] = expressionLiterals(bad);
    expect(() => assertPlaceholdersOnly(found.text)).toThrow('Bare attribute name "name"');
    expect(() => assertPlaceholdersOnly('attribute_exists(#pk) AND #version = :v')).not.toThrow();
  });

  test('buildUpdate emits placeholders only', () => {
    const u = buildUpdate({ name: 'x', version: 2, skipped: undefined }, ['deleted', 'size']);
    expect(u.UpdateExpression).toBe(
      'SET #name = :name, #version = :version REMOVE #deleted, #size',
    );
    expect(() => assertPlaceholdersOnly(u.UpdateExpression)).not.toThrow();
    expect(u.ExpressionAttributeNames).toEqual({
      '#name': 'name',
      '#version': 'version',
      '#deleted': 'deleted',
      '#size': 'size',
    });
    expect(() => buildUpdate({ 'a.b': 1 })).toThrow('Bad attribute name');
  });

  test('summaryProjection emits placeholders only', () => {
    const p = summaryProjection();
    expect(() => assertPlaceholdersOnly(p.ProjectionExpression)).not.toThrow();
    expect(p.ExpressionAttributeNames['#deleted']).toBe('deleted');
  });
});
