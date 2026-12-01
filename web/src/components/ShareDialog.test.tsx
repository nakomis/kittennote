import { ApiRequestError } from '@kittennote/core';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { mockClient, notebook, renderWithClient } from '@/test/mockClient';
import { ShareDialog, UNKNOWN_USER_MESSAGE } from './ShareDialog';

const share = {
  notebookId: 'nb1',
  userId: 'u2',
  email: 'mum@example.com',
  role: 'read' as const,
  createdAt: '2026-01-01T00:00:00Z',
};

describe('ShareDialog', () => {
  it('lists shares, changes a role and revokes', async () => {
    const client = mockClient({
      listShares: vi.fn().mockResolvedValue([share]),
      putShare: vi.fn().mockResolvedValue(share),
    });
    renderWithClient(<ShareDialog notebook={notebook()} onClose={() => {}} />, client);

    expect(await screen.findByText('mum@example.com')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Role for mum@example.com'), 'write');
    expect(client.putShare).toHaveBeenCalledWith('nb1', {
      email: 'mum@example.com',
      role: 'write',
    });

    await userEvent.click(screen.getByRole('button', { name: 'Revoke mum@example.com' }));
    expect(client.deleteShare).toHaveBeenCalledWith('nb1', 'u2');
  });

  it('shows a clear message when the email has never signed in (404 unknown_user)', async () => {
    const client = mockClient({
      putShare: vi.fn().mockRejectedValue(new ApiRequestError(404, 'unknown_user', 'No such user')),
    });
    renderWithClient(<ShareDialog notebook={notebook()} onClose={() => {}} />, client);

    await userEvent.type(screen.getByLabelText('Email address'), 'new@example.com');
    await userEvent.selectOptions(screen.getByLabelText('Role for new share'), 'write');
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(UNKNOWN_USER_MESSAGE);
    expect(alert).toHaveTextContent(/sign in to KittenNote once first/);
    expect(client.putShare).toHaveBeenCalledWith('nb1', {
      email: 'new@example.com',
      role: 'write',
    });
  });

  it('clears the field after a successful share and surfaces other errors verbatim', async () => {
    const client = mockClient({
      putShare: vi
        .fn()
        .mockResolvedValueOnce(share)
        .mockRejectedValueOnce(
          new ApiRequestError(400, 'bad_request', "You can't share with yourself"),
        ),
    });
    renderWithClient(<ShareDialog notebook={notebook()} onClose={() => {}} />, client);
    const input = screen.getByLabelText('Email address');
    await userEvent.type(input, 'a@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(input).toHaveValue(''));
    await userEvent.type(input, 'me@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("You can't share with yourself");
  });
});
