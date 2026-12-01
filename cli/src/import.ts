/** `kittennote import`: ENEX files → notebooks, idempotently. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import {
  type EnexNote,
  type EnexParseResult,
  type KittenNoteClient,
  type Notebook,
  parseEnex,
} from '@kittennote/core';

export type ImportClient = Pick<
  KittenNoteClient,
  'listNotebooks' | 'createNotebook' | 'createNote' | 'uploadAttachment'
>;

/** "Recipes (53 notes).enex" → "Recipes". */
export function notebookNameFromFile(path: string): string {
  const base = basename(path, extname(path))
    .replace(/\s*\(\d+\s+notes?\)\s*$/i, '')
    .trim();
  return base || 'Imported';
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * A ULID-shaped id derived from a seed: the timestamp part is the note's created date (so imported
 * notes sort chronologically) and the 80 "random" bits come from a hash of the seed. The same note
 * from the same file always gets the same id, which is what makes re-running an import idempotent.
 */
export function deterministicNoteId(seed: string, createdMs: number): string {
  let time = '';
  let t = Math.max(0, Math.floor(createdMs));
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const hash = createHash('sha256').update(seed).digest();
  let random = '';
  for (let i = 0; i < 16; i++) random += ALPHABET[hash[i] % 32];
  return time + random;
}

/** Ids for one file's notes. Notes with identical title and date get a counter so ids stay unique. */
export function noteIdFor(
  file: string,
  note: Pick<EnexNote, 'title' | 'createdAt' | 'updatedAt'>,
  seen: Map<string, number>,
): string {
  const created = note.createdAt ?? '';
  const key = `${basename(file)}\u0000${note.title}\u0000${created}`;
  const n = seen.get(key) ?? 0;
  seen.set(key, n + 1);
  const ms = Date.parse(note.createdAt ?? note.updatedAt ?? '') || 0;
  return deterministicNoteId(n === 0 ? key : `${key}\u0000${n}`, ms);
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Wraps fetch with retries on network errors, 429 and 5xx, with exponential backoff and jitter. */
export function retryingFetch(inner: typeof fetch = fetch, opts: RetryOptions = {}): typeof fetch {
  const attempts = opts.attempts ?? 6;
  const base = opts.baseDelayMs ?? 500;
  const sleep = opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = opts.random ?? Math.random;
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      try {
        res = await inner(input, init);
        if (res.status !== 429 && res.status < 500) return res;
        if (attempt >= attempts) return res;
      } catch (err) {
        if (attempt >= attempts) throw err;
      }
      const retryAfter = Number(res?.headers.get('retry-after'));
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : base * 2 ** (attempt - 1) * (0.5 + random());
      await res?.body?.cancel().catch(() => undefined);
      await sleep(delay);
    }
  }) as typeof fetch;
}

/** Runs `worker` over `items` with at most `concurrency` in flight. Never rejects. */
export async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
}

export interface ImportOptions {
  client: ImportClient | undefined;
  files: string[];
  notebook?: string;
  dryRun?: boolean;
  concurrency?: number;
  log?: (line: string) => void;
  /** Injected in tests. */
  readFile?: (path: string) => Promise<string>;
  parse?: (xml: string) => Promise<EnexParseResult>;
}

export interface FileSummary {
  file: string;
  notebook: string;
  notes: number;
  resources: number;
  warnings: number;
  parseErrors: number;
  imported: number;
  attachments: number;
  failed: number;
}

export interface ImportSummary {
  files: FileSummary[];
  totals: Omit<FileSummary, 'file' | 'notebook'>;
}

const ZERO = {
  notes: 0,
  resources: 0,
  warnings: 0,
  parseErrors: 0,
  imported: 0,
  attachments: 0,
  failed: 0,
};

export async function importFiles(opts: ImportOptions): Promise<ImportSummary> {
  const log = opts.log ?? console.log;
  const read = opts.readFile ?? ((p: string) => readFile(p, 'utf8'));
  const parse = opts.parse ?? parseEnex;
  const concurrency = opts.concurrency ?? 4;
  const summary: ImportSummary = { files: [], totals: { ...ZERO } };
  let owned: Notebook[] | undefined;

  for (const file of opts.files) {
    const name = opts.notebook ?? notebookNameFromFile(file);
    const fs: FileSummary = { file: basename(file), notebook: '', ...ZERO };
    summary.files.push(fs);
    // The notebook name is the file name; it is shown here, note titles never are.
    fs.notebook = name;
    let parsed: EnexParseResult;
    try {
      parsed = await parse(await read(file));
    } catch (err) {
      fs.parseErrors++;
      log(
        `${fs.file}: could not read or parse: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    fs.notes = parsed.notes.length;
    fs.parseErrors = parsed.errors.length;
    fs.resources = parsed.notes.reduce((n, note) => n + note.resources.length, 0);
    fs.warnings = parsed.notes.reduce((n, note) => n + note.warnings.length, 0);
    log(
      `${fs.file}: ${fs.notes} notes, ${fs.resources} resources, ${fs.warnings} warnings, ${fs.parseErrors} parse errors`,
    );
    if (opts.dryRun || !opts.client) continue;

    const client = opts.client;
    owned ??= (await client.listNotebooks()).filter((nb) => nb.role === 'owner');
    let notebook = owned.find((nb) => nb.name.toLowerCase() === name.toLowerCase());
    if (!notebook) {
      notebook = await client.createNotebook({ name });
      owned.push(notebook);
      log(`${fs.file}: created notebook "${name}"`);
    } else {
      log(`${fs.file}: using existing notebook "${name}"`);
    }
    const target = notebook;

    const seen = new Map<string, number>();
    const work = parsed.notes.map((note) => ({ note, id: noteIdFor(file, note, seen) }));
    let done = 0;
    await runPool(work, concurrency, async ({ note, id }, index) => {
      try {
        const created = await client.createNote(target.id, {
          id,
          title: note.title,
          doc: note.doc,
          tags: note.tags,
          sourceUrl: note.sourceUrl,
          createdAt: note.createdAt,
          updatedAt: note.updatedAt,
        });
        for (const res of note.resources) {
          if (created.attachments?.[res.sha256]) continue;
          await client.uploadAttachment(created.id, res.bytes, res.sha256, {
            mime: res.mime,
            filename: res.filename,
            width: res.width,
            height: res.height,
          });
          fs.attachments++;
        }
        fs.imported++;
      } catch (err) {
        fs.failed++;
        log(
          `${fs.file}: note #${index + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      done++;
      if (done % 25 === 0 || done === work.length) log(`${fs.file}: ${done}/${work.length}`);
    });
  }

  for (const f of summary.files) {
    for (const k of Object.keys(ZERO) as (keyof typeof ZERO)[]) summary.totals[k] += f[k];
  }
  return summary;
}

export function formatSummary(summary: ImportSummary, dryRun: boolean): string {
  const t = summary.totals;
  return [
    dryRun ? 'Dry run (nothing was uploaded)' : 'Import finished',
    `  files:        ${summary.files.length}`,
    `  notes parsed: ${t.notes}`,
    `  resources:    ${t.resources}`,
    `  warnings:     ${t.warnings}`,
    `  parse errors: ${t.parseErrors}`,
    ...(dryRun
      ? []
      : [
          `  imported:     ${t.imported}`,
          `  attachments:  ${t.attachments}`,
          `  failed:       ${t.failed}`,
        ]),
  ].join('\n');
}
