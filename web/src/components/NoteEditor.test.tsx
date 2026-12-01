import { ApiRequestError } from '@kittennote/core';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RETRY_DELAY_MS, SAVE_DELAY_MS } from '@/hooks/useAutosave';
import { mockClient, note, notebook, renderWithClient } from '@/test/mockClient';
import { NoteEditor } from './NoteEditor';

const handlers = () => ({
  writableNotebooks: [notebook()],
  tagSuggestions: ['cats', 'dogs'],
  onOpenNote: vi.fn(),
  onChanged: vi.fn(),
  onTrashed: vi.fn(),
});

const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

describe('NoteEditor autosave', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it('debounces edits and saves with the baseVersion it loaded', async () => {
    const client = mockClient();
    const h = handlers();
    renderWithClient(<NoteEditor note={note({ version: 3 })} access="owner" {...h} />, client);

    const title = screen.getByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Boots the cat' } });
    fireEvent.change(title, { target: { value: 'Boots the great' } });
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes');
    expect(client.updateNote).not.toHaveBeenCalled();

    await advance(SAVE_DELAY_MS);
    expect(client.updateNote).toHaveBeenCalledTimes(1);
    expect(client.updateNote).toHaveBeenCalledWith('n1', {
      baseVersion: 3,
      title: 'Boots the great',
    });
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
    expect(h.onChanged).toHaveBeenCalled();

    // The next save is based on the version the server just returned.
    fireEvent.change(title, { target: { value: 'Boots again' } });
    await advance(SAVE_DELAY_MS);
    expect(client.updateNote).toHaveBeenLastCalledWith('n1', {
      baseVersion: 4,
      title: 'Boots again',
    });
  });

  it('saves tag changes', async () => {
    const client = mockClient();
    renderWithClient(<NoteEditor note={note()} access="owner" {...handlers()} />, client);
    const input = screen.getByLabelText('Add tag');
    fireEvent.change(input, { target: { value: 'fluffy' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await advance(SAVE_DELAY_MS);
    expect(client.updateNote).toHaveBeenCalledWith('n1', {
      baseVersion: 3,
      tags: ['cats', 'fluffy'],
    });
  });

  it('shows a banner linking to the conflict copy and stops editing the original', async () => {
    const copy = note({ id: 'n2', title: 'Boots (conflict copy)' });
    const client = mockClient({
      updateNote: vi.fn().mockResolvedValue({ note: note({ version: 7 }), conflictCopy: copy }),
    });
    const h = handlers();
    renderWithClient(<NoteEditor note={note()} access="owner" {...h} />, client);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Mine' } });
    await advance(SAVE_DELAY_MS);

    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent(/saved as a separate note/i);
    const link = screen.getByRole('button', { name: /Boots \(conflict copy\)/ });
    fireEvent.click(link);
    expect(h.onOpenNote).toHaveBeenCalledWith('n2');
    expect(screen.getByLabelText('Title')).toHaveAttribute('readonly');
  });

  it('reports offline and retries with the same pending edit', async () => {
    const client = mockClient({
      updateNote: vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce({ note: note({ version: 4 }) }),
    });
    renderWithClient(<NoteEditor note={note()} access="owner" {...handlers()} />, client);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Offline edit' } });
    await advance(SAVE_DELAY_MS);
    expect(screen.getByRole('status')).toHaveTextContent('Offline — retrying');

    await advance(RETRY_DELAY_MS);
    expect(client.updateNote).toHaveBeenCalledTimes(2);
    expect(client.updateNote).toHaveBeenLastCalledWith('n1', {
      baseVersion: 3,
      title: 'Offline edit',
    });
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('stops and shows the error for a non-retryable failure', async () => {
    const client = mockClient({
      updateNote: vi.fn().mockRejectedValue(new ApiRequestError(403, 'forbidden', 'Not allowed')),
    });
    renderWithClient(<NoteEditor note={note()} access="owner" {...handlers()} />, client);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'x' } });
    await advance(SAVE_DELAY_MS);
    expect(screen.getByRole('status')).toHaveTextContent('Could not save');
    expect(screen.getByRole('alert')).toHaveTextContent('Not allowed');
    await advance(RETRY_DELAY_MS * 2);
    expect(client.updateNote).toHaveBeenCalledTimes(1);
  });

  it('flushes a pending edit when the note is closed', async () => {
    const client = mockClient();
    const { unmount } = renderWithClient(
      <NoteEditor note={note()} access="owner" {...handlers()} />,
      client,
    );
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Quick' } });
    unmount();
    await advance(0);
    expect(client.updateNote).toHaveBeenCalledWith('n1', { baseVersion: 3, title: 'Quick' });
  });
});

describe('NoteEditor permissions', () => {
  it('is read-only for the read role: no toolbar, locked title, non-editable body', () => {
    const client = mockClient();
    renderWithClient(<NoteEditor note={note()} access="read" {...handlers()} />, client);
    expect(screen.getByLabelText('Title')).toHaveAttribute('readonly');
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Add tag')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /trash/i })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Read-only');
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute(
      'contenteditable',
      'false',
    );
  });

  it('is editable with a toolbar for write access', () => {
    renderWithClient(<NoteEditor note={note()} access="write" {...handlers()} />);
    expect(screen.getByRole('toolbar')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute(
      'contenteditable',
      'true',
    );
  });

  it('trashes a note', async () => {
    const client = mockClient();
    const h = handlers();
    renderWithClient(<NoteEditor note={note()} access="owner" {...h} />, client);
    fireEvent.click(screen.getByRole('button', { name: /move note to trash/i }));
    await vi.waitFor(() => expect(h.onTrashed).toHaveBeenCalled());
    expect(client.trashNote).toHaveBeenCalledWith('n1');
  });

  it('offers restore and a confirmed delete-forever for a trashed note', async () => {
    const client = mockClient();
    const h = handlers();
    renderWithClient(
      <NoteEditor note={note({ trashedAt: '2026-02-01T00:00:00Z' })} access="owner" {...h} />,
      client,
    );
    expect(screen.getByLabelText('Title')).toHaveAttribute('readonly');
    fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }));
    // A React dialog, not window.confirm.
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/cannot be undone/);
    expect(client.purgeNote).not.toHaveBeenCalled();
    const buttons = screen.getAllByRole('button', { name: 'Delete forever' });
    fireEvent.click(buttons[buttons.length - 1]);
    await vi.waitFor(() => expect(client.purgeNote).toHaveBeenCalledWith('n1'));
    await vi.waitFor(() => expect(h.onTrashed).toHaveBeenCalled());
  });

  it('restores a trashed note', async () => {
    const client = mockClient();
    renderWithClient(
      <NoteEditor
        note={note({ trashedAt: '2026-02-01T00:00:00Z' })}
        access="owner"
        {...handlers()}
      />,
      client,
    );
    fireEvent.click(screen.getByRole('button', { name: /restore/i }));
    await vi.waitFor(() => expect(client.restoreNote).toHaveBeenCalledWith('n1'));
  });
});
