/** Request-body validation helpers. Everything throws 400 (or 413) on bad input. */
import { type Doc, isSafeUrl, validateDoc } from '@kittennote/core/model';
import { badRequest, tooLarge } from './errors';
import { MAX_DOC_BYTES } from './notes';

export type Body = Record<string, unknown>;

export function asObject(value: unknown): Body {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('Request body must be a JSON object');
  }
  return value as Body;
}

export function requiredString(body: Body, field: string, maxLength: number): string {
  const value = body[field];
  if (typeof value !== 'string') throw badRequest(`${field} must be a string`);
  if (value.length > maxLength) throw badRequest(`${field} is longer than ${maxLength} characters`);
  return value;
}

export function optionalString(body: Body, field: string, maxLength: number): string | undefined {
  if (body[field] === undefined) return undefined;
  return requiredString(body, field, maxLength);
}

/** A notebook name: trimmed, 1–200 characters. */
export function notebookName(body: Body): string {
  const name = requiredString(body, 'name', 1000).trim();
  if (name.length === 0 || name.length > 200) throw badRequest('name must be 1–200 characters');
  return name;
}

export const MAX_TITLE = 1000;

export function title(body: Body, required: true): string;
export function title(body: Body, required: false): string | undefined;
export function title(body: Body, required: boolean): string | undefined {
  if (!required && body.title === undefined) return undefined;
  return requiredString(body, 'title', MAX_TITLE);
}

/** Tags: trimmed, non-empty, ≤100 characters each, at most 100, duplicates (any case) dropped. */
export function tags(value: unknown): string[] {
  if (!Array.isArray(value)) throw badRequest('tags must be an array of strings');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') throw badRequest('tags must be an array of strings');
    const tag = raw.trim();
    if (tag.length === 0) continue;
    if (tag.length > 100) throw badRequest('a tag is longer than 100 characters');
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  if (out.length > 100) throw badRequest('at most 100 tags');
  return out;
}

/** Validates a doc: size first (413 over 4 MB), then structure via core's validateDoc. */
export function doc(value: unknown): Doc {
  if (value === undefined) throw badRequest('doc is required');
  const bytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
  if (bytes > MAX_DOC_BYTES) throw tooLarge('doc is larger than 4 MB');
  const err = validateDoc(value);
  if (err) throw badRequest(err);
  return value as Doc;
}

export function sourceUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || !isSafeUrl(value)) {
    throw badRequest('sourceUrl must be a safe URL');
  }
  return value;
}

/** An ISO-8601 timestamp, normalised to UTC `toISOString()` form. */
export function timestamp(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw badRequest(`${field} must be an ISO-8601 timestamp`);
  }
  return new Date(value).toISOString();
}

export function positiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw badRequest(`${field} must be a positive integer`);
  }
  return value;
}

/** Parses a query-string limit, defaulting and clamping. */
export function limitParam(raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw badRequest('limit must be a positive integer');
  return Math.min(n, max);
}
