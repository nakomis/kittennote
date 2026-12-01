/**
 * Helpers shared by the ENML and Markdown converters for building text marks.
 */
import type { Mark } from './doc';

/** Adds `extra` on top of `base`; a mark type already present is replaced by the newer one. */
export function addMarks(base: readonly Mark[], extra: readonly Mark[]): Mark[] {
  if (extra.length === 0) return base as Mark[];
  const out = base.filter((m) => !extra.some((e) => e.type === m.type));
  out.push(...extra);
  return out;
}

/**
 * TipTap's `code` mark excludes every other mark, so a code span keeps only itself.
 * Marks are also put in a stable order so equal sets compare equal.
 */
export function cleanMarks(marks: readonly Mark[]): Mark[] {
  if (marks.some((m) => m.type === 'code')) return [{ type: 'code' }];
  return [...marks].sort((a, b) => a.type.localeCompare(b.type));
}

/** A string that is equal exactly when two mark sets are equal. */
export function marksKey(marks: readonly Mark[] | undefined): string {
  if (!marks || marks.length === 0) return '';
  return marks.map((m) => `${m.type}:${m.attrs ? JSON.stringify(m.attrs) : ''}`).join('|');
}
