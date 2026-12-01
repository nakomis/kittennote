import type { KittenNoteClient, Note, Notebook, NoteSummary } from '@kittennote/core';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { ClientContext } from '@/api/client';

export const SHA = 'a'.repeat(64);

export function notebook(over: Partial<Notebook> = {}): Notebook {
  return {
    id: 'nb1',
    name: 'Cats',
    ownerId: 'u1',
    role: 'owner',
    seq: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    noteCount: 2,
    ...over,
  };
}

export function summary(over: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: 'n1',
    notebookId: 'nb1',
    title: 'Boots',
    snippet: 'A black cat',
    tags: [],
    version: 1,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    ...over,
  };
}

export function note(over: Partial<Note> = {}): Note {
  return {
    id: 'n1',
    notebookId: 'nb1',
    title: 'Boots',
    tags: ['cats'],
    version: 3,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }],
    },
    plainText: 'Hello',
    attachments: {},
    seq: 5,
    ...over,
  };
}

type Mocked = { [K in keyof KittenNoteClient]: ReturnType<typeof vi.fn> };

/** A KittenNoteClient whose every method is a vi.fn() with sensible defaults. */
export function mockClient(over: Record<string, unknown> = {}): KittenNoteClient & Mocked {
  const client = {
    me: vi.fn().mockResolvedValue({ id: 'u1', email: 'me@example.com' }),
    listNotebooks: vi.fn().mockResolvedValue([notebook()]),
    createNotebook: vi.fn().mockResolvedValue(notebook({ id: 'nb2', name: 'New' })),
    renameNotebook: vi.fn().mockResolvedValue(notebook()),
    deleteNotebook: vi.fn().mockResolvedValue(undefined),
    listNotes: vi.fn().mockResolvedValue([summary()]),
    createNote: vi.fn().mockResolvedValue(note()),
    getNote: vi.fn().mockResolvedValue(note()),
    updateNote: vi.fn().mockImplementation(async (_id: string, body: { baseVersion: number }) => ({
      note: note({ version: body.baseVersion + 1 }),
    })),
    trashNote: vi.fn().mockResolvedValue(note()),
    restoreNote: vi.fn().mockResolvedValue(note()),
    purgeNote: vi.fn().mockResolvedValue(undefined),
    moveNote: vi.fn().mockResolvedValue(note()),
    listTrash: vi.fn().mockResolvedValue([]),
    listTags: vi.fn().mockResolvedValue([{ name: 'cats', count: 2 }]),
    renameTag: vi.fn(),
    attachmentUploadUrl: vi.fn(),
    confirmAttachment: vi.fn(),
    attachmentUrl: vi.fn().mockResolvedValue('https://files.example/x'),
    uploadAttachment: vi.fn().mockResolvedValue(note({ version: 4 })),
    listShares: vi.fn().mockResolvedValue([]),
    putShare: vi.fn(),
    deleteShare: vi.fn().mockResolvedValue(undefined),
    search: vi.fn().mockResolvedValue([]),
    sync: vi.fn(),
    ...over,
  };
  return client as unknown as KittenNoteClient & Mocked;
}

export function renderWithClient<C extends KittenNoteClient = ReturnType<typeof mockClient>>(
  ui: ReactElement,
  client: C = mockClient() as unknown as C,
) {
  return {
    client,
    ...render(<ClientContext.Provider value={client}>{ui}</ClientContext.Provider>),
  };
}
