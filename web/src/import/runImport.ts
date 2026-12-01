import { type EnexNote, type KittenNoteClient, newId } from '@kittennote/core';

export const IMPORT_CONCURRENCY = 4;

export interface ImportError {
  title: string;
  message: string;
}

export interface ImportProgress {
  done: number;
  total: number;
  errors: ImportError[];
}

/** Runs `fn` over `items` with at most `limit` in flight. Never rejects: `fn` must handle its errors. */
export async function runPool<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export type ImportTarget = { kind: 'new'; name: string } | { kind: 'existing'; notebookId: string };

/** "Boots archive.enex" → "Boots archive". */
export function notebookNameFromFile(filename: string): string {
  return filename.replace(/\.enex$/i, '').trim() || 'Imported notes';
}

/**
 * Creates the notebook (if asked), then every note with its original dates and tags, then uploads
 * each note's resources. A failure in one note is recorded and does not stop the rest.
 */
export async function importNotes(
  client: KittenNoteClient,
  notes: EnexNote[],
  target: ImportTarget,
  onProgress: (p: ImportProgress) => void,
  concurrency = IMPORT_CONCURRENCY,
): Promise<{ notebookId: string; progress: ImportProgress }> {
  const notebookId =
    target.kind === 'existing'
      ? target.notebookId
      : (await client.createNotebook({ name: target.name })).id;
  const progress: ImportProgress = { done: 0, total: notes.length, errors: [] };
  onProgress({ ...progress, errors: [] });

  await runPool(notes, concurrency, async (note) => {
    const title = note.title || 'Untitled';
    try {
      const id = newId();
      await client.createNote(notebookId, {
        id,
        title: note.title,
        doc: note.doc,
        tags: note.tags,
        sourceUrl: note.sourceUrl,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      });
      const seen = new Set<string>();
      for (const r of note.resources) {
        if (seen.has(r.sha256)) continue;
        seen.add(r.sha256);
        try {
          await client.uploadAttachment(id, r.bytes, r.sha256, {
            mime: r.mime,
            filename: r.filename,
            width: r.width,
            height: r.height,
          });
        } catch (e) {
          progress.errors.push({
            title,
            message: `Attachment ${r.filename ?? r.sha256.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`,
          });
        }
      }
    } catch (e) {
      progress.errors.push({ title, message: e instanceof Error ? e.message : String(e) });
    }
    progress.done++;
    onProgress({ ...progress, errors: [...progress.errors] });
  });
  return { notebookId, progress };
}
