import { emptyDoc, isId, type Note, type Notebook } from '@kittennote/core';
import { describe, expect, it, vi } from 'vitest';
import {
  deterministicNoteId,
  formatSummary,
  type ImportClient,
  importFiles,
  notebookNameFromFile,
  noteIdFor,
  retryingFetch,
  runPool,
} from './import';

const enexNote = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  doc: emptyDoc(),
  tags: ['t'],
  createdAt: '2024-01-03T12:53:08.000Z',
  updatedAt: '2024-01-04T00:00:00.000Z',
  resources: [] as unknown[],
  warnings: [] as string[],
  ...extra,
});

const res = (sha: string) => ({
  md5: 'm',
  sha256: sha,
  mime: 'image/png',
  filename: 'f.png',
  bytes: new Uint8Array([1, 2]),
});

function fakeClient(opts: { failTitle?: string; existing?: Notebook[] } = {}) {
  const notes: { notebookId: string; id?: string; title: string }[] = [];
  const uploads: { noteId: string; sha: string }[] = [];
  const created: string[] = [];
  const client = {
    listNotebooks: vi.fn(async () => opts.existing ?? []),
    createNotebook: vi.fn(async ({ name }: { name: string }) => {
      created.push(name);
      return { id: `nb-${name}`, name, role: 'owner' } as Notebook;
    }),
    createNote: vi.fn(async (notebookId: string, body: { id?: string; title: string }) => {
      if (body.title === opts.failTitle) throw new Error('boom');
      notes.push({ notebookId, ...body });
      return { id: body.id, attachments: {} } as unknown as Note;
    }),
    uploadAttachment: vi.fn(async (noteId: string, _b: unknown, sha: string) => {
      uploads.push({ noteId, sha });
      return {} as Note;
    }),
  };
  return { client: client as unknown as ImportClient, notes, uploads, created, raw: client };
}

describe('notebookNameFromFile', () => {
  it('strips the extension and the note-count suffix', () => {
    expect(notebookNameFromFile('/x/Recipes (53 notes).enex')).toBe('Recipes');
    expect(notebookNameFromFile('Work (1 note).ENEX')).toBe('Work');
    expect(notebookNameFromFile('Plain.enex')).toBe('Plain');
    expect(notebookNameFromFile('My (Old) Stuff (7 notes).enex')).toBe('My (Old) Stuff');
    expect(notebookNameFromFile('(3 notes).enex')).toBe('Imported');
  });
});

describe('deterministic ids', () => {
  it('produces valid, stable ULIDs with the created time in front', () => {
    const ms = Date.parse('2024-01-03T12:53:08.000Z');
    const a = deterministicNoteId('seed', ms);
    expect(isId(a)).toBe(true);
    expect(a).toBe(deterministicNoteId('seed', ms));
    expect(a).not.toBe(deterministicNoteId('other', ms));
    expect(a.slice(0, 10)).toBe(deterministicNoteId('other', ms).slice(0, 10));
    expect(deterministicNoteId('x', 0)).toMatch(/^0{10}/);
  });

  it('disambiguates identical notes within a file but is stable across runs', () => {
    const note = { title: 'Same', createdAt: '2024-01-03T12:53:08.000Z' };
    const run = () => {
      const seen = new Map<string, number>();
      return [noteIdFor('/a/F.enex', note, seen), noteIdFor('/a/F.enex', note, seen)];
    };
    const [a, b] = run();
    expect(a).not.toBe(b);
    expect(run()).toEqual([a, b]);
    expect(noteIdFor('/a/G.enex', note, new Map())).not.toBe(a);
  });

  it('copes with notes that have no dates', () => {
    expect(isId(noteIdFor('f', { title: 't' }, new Map()))).toBe(true);
  });
});

describe('retryingFetch', () => {
  const sleeps: number[] = [];
  const opts = {
    sleep: async (ms: number) => void sleeps.push(ms),
    random: () => 0.5,
    baseDelayMs: 100,
  };

  it('retries 429 and 5xx with exponential backoff, then succeeds', async () => {
    sleeps.length = 0;
    const inner = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const res = await retryingFetch(inner as typeof fetch, opts)('https://x');
    expect(res.status).toBe(200);
    expect(sleeps).toEqual([100, 200]);
  });

  it('honours Retry-After', async () => {
    sleeps.length = 0;
    const inner = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '3' } }))
      .mockResolvedValueOnce(new Response('ok'));
    await retryingFetch(inner as typeof fetch, opts)('https://x');
    expect(sleeps).toEqual([3000]);
  });

  it('retries network errors and gives up after the attempt limit', async () => {
    const inner = vi.fn().mockRejectedValue(new Error('ECONNRESET'));
    await expect(
      retryingFetch(inner as typeof fetch, { ...opts, attempts: 3 })('https://x'),
    ).rejects.toThrow('ECONNRESET');
    expect(inner).toHaveBeenCalledTimes(3);
    const always500 = vi.fn(async () => new Response('', { status: 500 }));
    const out = await retryingFetch(always500 as typeof fetch, { ...opts, attempts: 2 })(
      'https://x',
    );
    expect(out.status).toBe(500);
    expect(always500).toHaveBeenCalledTimes(2);
  });

  it('does not retry client errors', async () => {
    const inner = vi.fn(async () => new Response('', { status: 404 }));
    expect((await retryingFetch(inner as typeof fetch, opts)('https://x')).status).toBe(404);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

describe('runPool', () => {
  it('never exceeds the concurrency limit and visits every item', async () => {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    await runPool([...Array(20).keys()], 4, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      seen.push(n);
      active--;
    });
    expect(peak).toBe(4);
    expect(seen.sort((a, b) => a - b)).toEqual([...Array(20).keys()]);
  });
});

describe('importFiles', () => {
  const parse = (notes: ReturnType<typeof enexNote>[], errors: { message: string }[] = []) =>
    vi.fn(async () => ({ notes, errors })) as never;

  it('dry run parses and counts without touching the API', async () => {
    const log = vi.fn();
    const summary = await importFiles({
      client: undefined,
      files: ['/d/Work (2 notes).enex'],
      dryRun: true,
      log,
      readFile: async () => 'xml',
      parse: parse([enexNote('a', { resources: [res('s1')], warnings: ['w'] }), enexNote('b')]),
    });
    expect(summary.totals).toMatchObject({ notes: 2, resources: 1, warnings: 1, imported: 0 });
    expect(formatSummary(summary, true)).toContain('Dry run');
    expect(log.mock.calls.flat().join('\n')).not.toMatch(/\ba\b.*title/);
  });

  it('creates a notebook named after the file, then notes and attachments', async () => {
    const f = fakeClient();
    const summary = await importFiles({
      client: f.client,
      files: ['/d/Recipes (2 notes).enex'],
      log: () => undefined,
      readFile: async () => 'xml',
      parse: parse([enexNote('one', { resources: [res('s1'), res('s2')] }), enexNote('two')]),
    });
    expect(f.created).toEqual(['Recipes']);
    expect(f.notes.map((n) => [n.notebookId, n.title])).toEqual([
      ['nb-Recipes', 'one'],
      ['nb-Recipes', 'two'],
    ]);
    expect(f.notes.every((n) => isId(n.id))).toBe(true);
    expect(f.uploads.map((u) => u.sha)).toEqual(['s1', 's2']);
    expect(summary.totals).toMatchObject({ imported: 2, attachments: 2, failed: 0 });
    expect(formatSummary(summary, false)).toContain('imported:     2');
  });

  it('reuses an existing owned notebook (case-insensitive) but not a shared one', async () => {
    const existing = [
      { id: 'shared', name: 'Work', role: 'read' },
      { id: 'mine', name: 'work', role: 'owner' },
    ] as Notebook[];
    const f = fakeClient({ existing });
    await importFiles({
      client: f.client,
      files: ['/d/Work.enex'],
      log: () => undefined,
      readFile: async () => 'xml',
      parse: parse([enexNote('n')]),
    });
    expect(f.created).toEqual([]);
    expect(f.notes[0].notebookId).toBe('mine');
  });

  it('uses --notebook for every file, creating it once', async () => {
    const f = fakeClient();
    await importFiles({
      client: f.client,
      files: ['/d/A.enex', '/d/B.enex'],
      notebook: 'Everything',
      log: () => undefined,
      readFile: async () => 'xml',
      parse: parse([enexNote('n')]),
    });
    expect(f.created).toEqual(['Everything']);
    expect(f.notes).toHaveLength(2);
  });

  it('is idempotent: the same file produces the same ids, and stored attachments are skipped', async () => {
    const first = fakeClient();
    const opts = {
      files: ['/d/A.enex'],
      log: () => undefined,
      readFile: async () => 'xml',
      parse: parse([enexNote('n', { resources: [res('s1')] })]),
    };
    await importFiles({ ...opts, client: first.client });
    const second = fakeClient();
    second.raw.createNote.mockImplementation(
      async (_nb: string, body: { id?: string }) =>
        ({ id: body.id, attachments: { s1: {} } }) as never,
    );
    await importFiles({ ...opts, client: second.client });
    expect(second.raw.createNote.mock.calls[0][1].id).toBe(first.notes[0].id);
    expect(second.uploads).toEqual([]);
  });

  it('counts failures and carries on', async () => {
    const f = fakeClient({ failTitle: 'bad' });
    const logs: string[] = [];
    const summary = await importFiles({
      client: f.client,
      files: ['/d/A.enex'],
      log: (l) => logs.push(l),
      readFile: async () => 'xml',
      parse: parse([enexNote('bad'), enexNote('good')], [{ message: 'skipped' }]),
    });
    expect(summary.totals).toMatchObject({ imported: 1, failed: 1, parseErrors: 1 });
    expect(logs.join('\n')).not.toContain('bad\n');
    expect(logs.some((l) => l.includes('note #1 failed: boom'))).toBe(true);
  });

  it('reports an unreadable file as a parse error', async () => {
    const f = fakeClient();
    const summary = await importFiles({
      client: f.client,
      files: ['/d/A.enex'],
      log: () => undefined,
      readFile: async () => {
        throw new Error('ENOENT');
      },
    });
    expect(summary.totals.parseErrors).toBe(1);
    expect(f.raw.createNote).not.toHaveBeenCalled();
  });
});
