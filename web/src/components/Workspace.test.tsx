import type { SearchResult } from '@kittennote/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { mockClient, note, notebook, renderWithClient, summary } from '@/test/mockClient';
import { Workspace } from './Workspace';

function setup(nav = {}, clientOver: Record<string, unknown> = {}) {
  const client = mockClient({
    listNotebooks: vi
      .fn()
      .mockResolvedValue([
        notebook({ id: 'nb1', name: 'Cats', noteCount: 2 }),
        notebook({ id: 'nb2', name: 'Empty', noteCount: 0 }),
        notebook({ id: 'nb3', name: 'Mum’s recipes', role: 'read', ownerId: 'u9', noteCount: 1 }),
      ]),
    ...clientOver,
  });
  const onNav = vi.fn();
  const onSignOut = vi.fn();
  const view = renderWithClient(
    <Workspace nav={nav} onNav={onNav} userEmail="me@example.com" onSignOut={onSignOut} />,
    client,
  );
  return { ...view, onNav, onSignOut };
}

describe('Workspace', () => {
  it('shows notebooks with counts, role badges, shared section, tags and the signed-in user', async () => {
    setup();
    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    expect(await within(nav).findByText('Cats')).toBeInTheDocument();
    expect(within(nav).getByText('Empty')).toBeInTheDocument();
    expect(within(nav).getByText('Mum’s recipes')).toBeInTheDocument();
    expect(within(nav).getByText('Read only')).toBeInTheDocument();
    expect(within(nav).getByText('Shared with me')).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: /^Cats\s*2$/ })).toBeInTheDocument();
    expect(await within(nav).findByText('cats', { selector: 'span.truncate' })).toBeInTheDocument();
    expect(within(nav).getByText('me@example.com')).toBeInTheDocument();
    expect(screen.getByText(/^v0\.0\.0-dev · KittenNote/)).toBeInTheDocument();
  });

  it('lists all notes sorted newest first and opens one', async () => {
    const { onNav } = setup(
      { v: 'all' },
      {
        listNotes: vi
          .fn()
          .mockImplementation(async (id: string) =>
            id === 'nb1'
              ? [summary({ id: 'old', title: 'Older', updatedAt: '2026-01-01T00:00:00Z' })]
              : id === 'nb2'
                ? [summary({ id: 'new', title: 'Newer', updatedAt: '2026-03-01T00:00:00Z' })]
                : [],
          ),
      },
    );
    const list = screen.getByRole('region', { name: 'Notes' });
    await within(list).findByText('Newer');
    const titles = within(list)
      .getAllByRole('button')
      .map((b) => b.textContent)
      .filter((t) => /Newer|Older/.test(t ?? ''));
    expect(titles[0]).toContain('Newer');
    await userEvent.click(within(list).getByText('Older'));
    expect(onNav).toHaveBeenCalledWith({ v: 'all', note: 'old' });
  });

  it('creates a note in the selected notebook', async () => {
    const { client, onNav } = setup({ v: 'notebook', id: 'nb1' });
    await userEvent.click(await screen.findByRole('button', { name: 'New note' }));
    await waitFor(() => expect(client.createNote).toHaveBeenCalled());
    const [nbId, body] = client.createNote.mock.calls[0];
    expect(nbId).toBe('nb1');
    expect(body.title).toBe('');
    expect(body.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(onNav).toHaveBeenCalledWith(expect.objectContaining({ note: 'n1' }));
  });

  it('hides "New note" in a read-only notebook', async () => {
    setup({ v: 'notebook', id: 'nb3' });
    await screen.findByRole('heading', { name: 'Mum’s recipes' });
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument();
  });

  it('creates a notebook through a dialog', async () => {
    const { client, onNav } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'New notebook' }));
    await userEvent.type(await screen.findByLabelText('Notebook name'), 'Holidays');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(client.createNotebook).toHaveBeenCalledWith({ name: 'Holidays' }));
    expect(onNav).toHaveBeenCalledWith({ v: 'notebook', id: 'nb2' });
  });

  it('renames a notebook from its menu', async () => {
    const { client } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Empty' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Rename…' }));
    const input = await screen.findByLabelText('Notebook name');
    await userEvent.clear(input);
    await userEvent.type(input, 'Vacant');
    await userEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(client.renameNotebook).toHaveBeenCalledWith('nb2', 'Vacant'));
  });

  it('disables delete with a hint when the notebook has notes', async () => {
    const { client } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Cats' }));
    const del = await screen.findByRole('menuitem', { name: 'Delete…' });
    expect(del).toHaveAttribute('data-disabled');
    expect(screen.getByText(/move or trash its notes before deleting/i)).toBeInTheDocument();
    await userEvent.click(del);
    expect(client.deleteNotebook).not.toHaveBeenCalled();
  });

  it('deletes an empty notebook after a React confirmation', async () => {
    const { client } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Empty' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog');
    expect(client.deleteNotebook).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete notebook' }));
    await waitFor(() => expect(client.deleteNotebook).toHaveBeenCalledWith('nb2'));
  });

  it('lets a grantee leave a shared notebook', async () => {
    const { client } = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Mum’s recipes' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Leave notebook…' }));
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Leave' }),
    );
    await waitFor(() => expect(client.deleteShare).toHaveBeenCalledWith('nb3', 'u1'));
  });

  it('opens the share dialog for an owned notebook', async () => {
    setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Actions for Cats' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Share…' }));
    expect(await screen.findByRole('dialog', { name: /Share “Cats”/ })).toBeInTheDocument();
  });

  it('searches from the sidebar box', async () => {
    const { onNav } = setup();
    await userEvent.type(screen.getByLabelText('Search notes'), 'whiskers{Enter}');
    expect(onNav).toHaveBeenCalledWith({ v: 'search', q: 'whiskers' });
  });

  it('shows search results with highlights and notebook/tag filters', async () => {
    const hit: SearchResult = {
      ...summary({ id: 's1', title: 'Whisker notes' }),
      highlight: 'a «whisker» was found',
      score: 3,
    };
    const { client, onNav } = setup(
      { v: 'search', q: 'whisker', nb: 'nb1' },
      { search: vi.fn().mockResolvedValue([hit]) },
    );
    const list = screen.getByRole('region', { name: 'Notes' });
    const mark = await within(list).findByText('whisker', { selector: 'mark' });
    expect(mark).toBeInTheDocument();
    expect(client.search).toHaveBeenCalledWith('whisker', { notebookId: 'nb1', tag: undefined });

    await userEvent.selectOptions(screen.getByLabelText('Filter by tag'), 'cats');
    expect(onNav).toHaveBeenCalledWith(expect.objectContaining({ tag: 'cats', q: 'whisker' }));
  });

  it('lists the trash', async () => {
    setup(
      { v: 'trash' },
      { listTrash: vi.fn().mockResolvedValue([summary({ id: 't1', title: 'Binned' })]) },
    );
    expect(await screen.findByText('Binned')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New note' })).not.toBeInTheDocument();
  });

  it('shows an empty-trash message', async () => {
    setup({ v: 'trash' });
    expect(await screen.findByText('Trash is empty.')).toBeInTheDocument();
  });

  it('filters by tag across notebooks', async () => {
    const { client } = setup({ v: 'tag', id: 'cats' });
    await screen.findByRole('heading', { name: 'Tag: cats' });
    await waitFor(() => expect(client.listNotes).toHaveBeenCalledWith('nb1', 'cats'));
  });

  it('loads the selected note into the editor with the right role', async () => {
    setup(
      { v: 'notebook', id: 'nb3', note: 'n9' },
      { getNote: vi.fn().mockResolvedValue(note({ id: 'n9', notebookId: 'nb3', title: 'Pie' })) },
    );
    expect(await screen.findByDisplayValue('Pie')).toHaveAttribute('readonly');
  });

  it('says so when a note cannot be found', async () => {
    const { ApiRequestError } = await import('@kittennote/core');
    setup(
      { note: 'gone' },
      { getNote: vi.fn().mockRejectedValue(new ApiRequestError(404, 'not_found', 'nope')) },
    );
    expect(await screen.findByText(/no longer exists/i)).toBeInTheDocument();
  });

  it('signs out', async () => {
    const { onSignOut } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(onSignOut).toHaveBeenCalled();
  });

  it('opens the Evernote import page', async () => {
    setup({ v: 'import' });
    expect(
      await screen.findByRole('heading', { name: 'Import from Evernote' }),
    ).toBeInTheDocument();
  });
});
