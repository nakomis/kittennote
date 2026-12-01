import {
  ApiRequestError,
  isId,
  type Note,
  type Notebook,
  type NoteSummary,
} from '@kittennote/core';
import { describe, expect, it, type Mock, vi } from 'vitest';
import { type McpClient, resolveNotebook, runTool, ToolError, tools } from './tools';

const nb = (id: string, name: string, role: Notebook['role'] = 'owner', noteCount = 1): Notebook =>
  ({ id, name, role, noteCount, ownerId: 'u', seq: 0, createdAt: '', updatedAt: '' }) as Notebook;

const para = (value: string) => ({
  type: 'paragraph' as const,
  content: [{ type: 'text' as const, text: value }],
});

const note = (over: Partial<Note> = {}): Note =>
  ({
    id: 'N1',
    notebookId: 'NB1',
    title: 'Title',
    tags: ['a'],
    version: 3,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-02T00:00:00.000Z',
    doc: { type: 'doc', content: [para('Body **text**')] },
    plainText: 'Body',
    attachments: {},
    seq: 1,
    ...over,
  }) as Note;

function mockClient(overrides: Partial<Record<keyof McpClient, unknown>> = {}) {
  const client = {
    search: vi.fn(async () => []),
    getNote: vi.fn(async () => note()),
    listNotebooks: vi.fn(async () => [nb('NB1', 'Work'), nb('NB2', 'Home')]),
    listNotes: vi.fn(async () => []),
    createNote: vi.fn(async (_nb: string, body: { id?: string; title: string }) =>
      note({ id: body.id, title: body.title }),
    ),
    updateNote: vi.fn(async (_id: string, body: { title?: string; tags?: string[] }) => ({
      note: note({
        version: 4,
        ...(body.title && { title: body.title }),
        ...(body.tags && { tags: body.tags }),
      }),
    })),
    moveNote: vi.fn(async () => note({ notebookId: 'NB2' })),
    listTags: vi.fn(async () => []),
    ...overrides,
  };
  return client as typeof client & McpClient;
}

const callsOf = (fn: unknown) => (fn as Mock).mock.calls;

const tool = (name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t as unknown as { handler: (args: unknown, c: McpClient) => Promise<string> };
};
const call = (name: string, args: unknown, client: McpClient) => tool(name).handler(args, client);

describe('resolveNotebook', () => {
  it('matches by id, then by name case-insensitively', async () => {
    const c = mockClient();
    expect((await resolveNotebook(c, 'NB2')).name).toBe('Home');
    expect((await resolveNotebook(c, ' work ')).id).toBe('NB1');
  });

  it('prefers the owned notebook when names clash and complains when still ambiguous', async () => {
    const c = mockClient({
      listNotebooks: async () => [nb('A', 'Shared', 'write'), nb('B', 'shared', 'owner')],
    });
    expect((await resolveNotebook(c, 'SHARED')).id).toBe('B');
    const d = mockClient({
      listNotebooks: async () => [nb('A', 'X', 'write'), nb('B', 'x', 'write')],
    });
    await expect(resolveNotebook(d, 'x')).rejects.toThrow(/use one of these ids: A, B/);
  });

  it('lists the options when nothing matches and refuses read-only notebooks for writes', async () => {
    const c = mockClient({
      listNotebooks: async () => [nb('A', 'Mine'), nb('R', 'Readonly', 'read')],
    });
    await expect(resolveNotebook(c, 'nope')).rejects.toThrow(/Available: Mine, Readonly/);
    await expect(resolveNotebook(c, 'Readonly', { writable: true })).rejects.toThrow(/read-only/);
    expect((await resolveNotebook(c, 'Readonly')).id).toBe('R');
  });
});

describe('runTool', () => {
  it('wraps success and failure', async () => {
    expect(await runTool(async () => 'fine')).toEqual({
      content: [{ type: 'text', text: 'fine' }],
    });
    const api = await runTool(async () => {
      throw new ApiRequestError(404, 'not_found', 'nope');
    });
    expect(api.isError).toBe(true);
    expect(api.content[0].text).toContain('404 not_found');
    const plain = await runTool(async () => {
      throw new ToolError('bad');
    });
    expect(plain.content[0].text).toBe('bad');
    expect((await runTool(async () => Promise.reject('str'))).content[0].text).toBe('str');
  });
});

describe('search_notes', () => {
  it('passes filters through, resolving the notebook name', async () => {
    const hit = {
      id: 'N1',
      notebookId: 'NB1',
      title: 'Soup',
      tags: ['food'],
      updatedAt: '2024-02-03T00:00:00Z',
      highlight: 'hot «soup»\n today',
      score: 1,
    };
    const c = mockClient({ search: vi.fn(async () => [hit]) });
    const out = await call(
      'search_notes',
      { query: 'soup', notebook: 'work', tag: 'food', limit: 5 },
      c,
    );
    expect(c.search).toHaveBeenCalledWith('soup', { notebookId: 'NB1', tag: 'food', limit: 5 });
    expect(out).toContain('N1  Soup  (Work, 2024-02-03) [food]');
    expect(out).toContain('hot «soup» today');
  });

  it('defaults the limit and reports no results', async () => {
    const c = mockClient();
    expect(await call('search_notes', { query: 'zzz' }, c)).toBe('No notes match "zzz".');
    expect(c.search).toHaveBeenCalledWith('zzz', {
      notebookId: undefined,
      tag: undefined,
      limit: 20,
    });
  });
});

describe('get_note', () => {
  it('renders metadata and Markdown', async () => {
    const out = await call(
      'get_note',
      { id: 'N1' },
      mockClient({
        getNote: async () => note({ sourceUrl: 'https://x.test', trashedAt: '2024-03-01' }),
      }),
    );
    expect(out).toContain('# Title');
    expect(out).toContain('- notebook: Work');
    expect(out).toContain('- version: 3');
    expect(out).toContain('- source: https://x.test');
    expect(out).toContain('- trashed: 2024-03-01');
    expect(out.endsWith('Body \\*\\*text\\*\\*')).toBe(true);
  });
});

describe('list_notebooks / list_notes / list_tags', () => {
  it('lists notebooks', async () => {
    expect(await call('list_notebooks', {}, mockClient())).toBe(
      '- NB1  Work  (1 notes, owner)\n- NB2  Home  (1 notes, owner)',
    );
    expect(await call('list_notebooks', {}, mockClient({ listNotebooks: async () => [] }))).toBe(
      'No notebooks.',
    );
  });

  it('lists notes in a notebook, with a tag filter', async () => {
    const summary: NoteSummary = {
      id: 'N9',
      notebookId: 'NB1',
      title: '',
      snippet: '',
      tags: [],
      version: 1,
      createdAt: '',
      updatedAt: '2024-05-06T00:00:00Z',
    };
    const c = mockClient({ listNotes: vi.fn(async () => [summary]) });
    const out = await call('list_notes', { notebook: 'Work', tag: 't' }, c);
    expect(c.listNotes).toHaveBeenCalledWith('NB1', 't');
    expect(out).toContain('1 notes in "Work"');
    expect(out).toContain('N9  (untitled)  (Work, 2024-05-06)');
    expect(await call('list_notes', { notebook: 'Work', tag: 'zz' }, mockClient())).toBe(
      'No notes in "Work" tagged "zz".',
    );
  });

  it('lists tags', async () => {
    expect(await call('list_tags', {}, mockClient())).toBe('No tags.');
    expect(
      await call('list_tags', {}, mockClient({ listTags: async () => [{ name: 'a', count: 2 }] })),
    ).toBe('- a (2)');
  });
});

describe('create_note', () => {
  it('converts Markdown to a valid doc, makes an id and de-duplicates tags', async () => {
    const c = mockClient();
    const out = await call(
      'create_note',
      {
        notebook: 'Home',
        title: 'Shopping',
        markdown: '- [ ] milk\n- [x] eggs',
        tags: ['food', ' food ', ''],
      },
      c,
    );
    const [notebookId, body] = callsOf(c.createNote)[0] as unknown as [
      string,
      { id: string; title: string; doc: { content: { type: string }[] }; tags: string[] },
    ];
    expect(notebookId).toBe('NB2');
    expect(isId(body.id)).toBe(true);
    expect(body.doc.content[0].type).toBe('taskList');
    expect(body.tags).toEqual(['food']);
    expect(out).toContain('Created note');
  });

  it('refuses read-only notebooks', async () => {
    const c = mockClient({ listNotebooks: async () => [nb('R', 'Ro', 'read')] });
    await expect(
      call('create_note', { notebook: 'Ro', title: 't', markdown: 'x' }, c),
    ).rejects.toThrow(/read-only/);
  });
});

describe('update_note', () => {
  it('sends the current version as baseVersion and only the fields given', async () => {
    const c = mockClient();
    const out = await call('update_note', { id: 'N1', markdown: '# New', title: 'T2' }, c);
    const [, body] = callsOf(c.updateNote)[0] as unknown as [string, Record<string, unknown>];
    expect(body.baseVersion).toBe(3);
    expect(body.title).toBe('T2');
    expect(body).toHaveProperty('doc');
    expect(body).not.toHaveProperty('tags');
    expect(out).toContain('version 4');
  });

  it('reports a conflict copy', async () => {
    const c = mockClient({
      updateNote: async () => ({
        note: note(),
        conflictCopy: note({ id: 'COPY', title: 'Title (conflict copy)' }),
      }),
    });
    const out = await call('update_note', { id: 'N1', tags: ['x'] }, c);
    expect(out).toContain('Conflict');
    expect(out).toContain('COPY');
  });

  it('requires something to change', async () => {
    await expect(call('update_note', { id: 'N1' }, mockClient())).rejects.toThrow(
      /Nothing to update/,
    );
  });
});

describe('tag_note', () => {
  it('adds and removes case-insensitively', async () => {
    const c = mockClient({ getNote: async () => note({ tags: ['Alpha', 'beta'] }) });
    const out = await call('tag_note', { id: 'N1', add: ['gamma', 'ALPHA'], remove: ['BETA'] }, c);
    const [, body] = callsOf(c.updateNote)[0] as unknown as [
      string,
      { tags: string[]; baseVersion: number },
    ];
    expect(body.tags).toEqual(['Alpha', 'gamma']);
    expect(body.baseVersion).toBe(3);
    expect(out).toContain('[Alpha, gamma]');
  });

  it('does nothing when the tags would not change, and validates input', async () => {
    const c = mockClient({ getNote: async () => note({ tags: ['a'] }) });
    expect(await call('tag_note', { id: 'N1', add: ['a'] }, c)).toContain('unchanged');
    expect(c.updateNote).not.toHaveBeenCalled();
    await expect(call('tag_note', { id: 'N1' }, c)).rejects.toThrow(/add and\/or remove/);
  });

  it('reports a conflict copy', async () => {
    const c = mockClient({
      updateNote: async () => ({ note: note(), conflictCopy: note({ id: 'C2' }) }),
    });
    expect(await call('tag_note', { id: 'N1', add: ['new'] }, c)).toContain('C2');
  });
});

describe('move_note', () => {
  it('moves to the named notebook', async () => {
    const c = mockClient();
    const out = await call('move_note', { id: 'N1', notebook: 'home' }, c);
    expect(c.moveNote).toHaveBeenCalledWith('N1', { notebookId: 'NB2' });
    expect(out).toContain('to "Home"');
  });
});
