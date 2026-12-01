import type { SearchResult } from '@kittennote/core/model';
import { type NotebookAccess, resolveNotebook, visibleNotebooks } from '../shared/access';
import { badRequest } from '../shared/errors';
import { type ApiRequest, type ApiResponse, ok } from '../shared/http';
import { isLive, type NoteItem, querySummaries, toSummary } from '../shared/notes';
import { limitParam } from '../shared/validate';

const TITLE_WEIGHT = 10;
const TAG_WEIGHT = 5;
const BODY_WEIGHT = 1;
const HIGHLIGHT_BEFORE = 60;
const HIGHLIGHT_AFTER = 120;

export function terms(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))];
}

/** Scores a note against every term; undefined when any term is missing (all must match). */
export function score(
  note: Pick<NoteItem, 'title' | 'plainText' | 'tags'>,
  words: string[],
): number | undefined {
  const title = (note.title ?? '').toLowerCase();
  const body = (note.plainText ?? '').toLowerCase();
  const tags = (note.tags ?? []).map((t) => t.toLowerCase());
  let total = 0;
  for (const word of words) {
    let s = 0;
    if (title.includes(word)) s += TITLE_WEIGHT;
    if (tags.some((t) => t.includes(word))) s += TAG_WEIGHT;
    if (body.includes(word)) s += BODY_WEIGHT;
    if (s === 0) return undefined;
    total += s;
  }
  return total;
}

/** Text around the first match of any term, with the match wrapped in «». */
export function highlight(note: Pick<NoteItem, 'title' | 'plainText'>, words: string[]): string {
  for (const source of [note.plainText ?? '', note.title ?? '']) {
    const flat = source.replace(/\s+/g, ' ');
    const lower = flat.toLowerCase();
    let at = -1;
    let len = 0;
    for (const word of words) {
      const i = lower.indexOf(word);
      if (i !== -1 && (at === -1 || i < at)) {
        at = i;
        len = word.length;
      }
    }
    if (at === -1) continue;
    const start = Math.max(0, at - HIGHLIGHT_BEFORE);
    const end = Math.min(flat.length, at + len + HIGHLIGHT_AFTER);
    return `${start > 0 ? '…' : ''}${flat.slice(start, at)}«${flat.slice(at, at + len)}»${flat.slice(at + len, end)}${end < flat.length ? '…' : ''}`;
  }
  return '';
}

/**
 * GET /search?q=&notebookId=&tag=&limit= — case-insensitive; every term must appear in the title,
 * text or tags; title hits rank higher. Scans the caller's visible notebooks (no index service:
 * fine at thousands of notes).
 */
export async function search(req: ApiRequest): Promise<ApiResponse> {
  const words = terms(req.query.q ?? '');
  if (words.length === 0) throw badRequest('q is required');
  const limit = limitParam(req.query.limit, 50, 200);
  const tag = req.query.tag?.toLowerCase();

  const notebooks: NotebookAccess[] = req.query.notebookId
    ? [await resolveNotebook(req.caller, req.query.notebookId)]
    : await visibleNotebooks(req.caller);
  const perNotebook = await Promise.all(notebooks.map((nb) => querySummaries(nb.notebookId)));

  const results: SearchResult[] = [];
  for (const note of perNotebook.flat()) {
    if (!isLive(note)) continue;
    if (tag && !(note.tags ?? []).some((t) => t.toLowerCase() === tag)) continue;
    const s = score(note, words);
    if (s === undefined) continue;
    results.push({ ...toSummary(note), highlight: highlight(note, words), score: s });
  }
  results.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  return ok({ items: results.slice(0, limit) });
}
