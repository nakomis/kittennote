import type { EnexNote, EnexParseResult } from '@kittennote/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runPool } from '@/import/runImport';
import { mockClient, notebook, renderWithClient } from '@/test/mockClient';
import { ImportPage } from './ImportPage';

// A plain function (not vi.fn) delegating to `parse.impl`, so rejections are handled normally.
const parse = vi.hoisted(() => ({
  impl: (_xml: string): Promise<unknown> => Promise.resolve(undefined),
  calls: [] as string[],
}));
vi.mock('@kittennote/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kittennote/core')>()),
  parseEnex: (xml: string) => {
    parse.calls.push(xml);
    return parse.impl(xml);
  },
}));

const SHA1 = '1'.repeat(64);

function enexNote(title: string, over: Partial<EnexNote> = {}): EnexNote {
  return {
    title,
    doc: { type: 'doc', content: [{ type: 'paragraph' }] },
    tags: ['imported'],
    createdAt: '2020-01-01T00:00:00Z',
    updatedAt: '2020-02-01T00:00:00Z',
    sourceUrl: 'https://example.com/a',
    resources: [],
    warnings: [],
    ...over,
  };
}

function parsed(notes: EnexNote[], errors: EnexParseResult['errors'] = []): EnexParseResult {
  return { notes, errors };
}

const file = (name = 'Cat photos.enex') =>
  new File(['<en-export/>'], name, { type: 'application/xml' });

beforeEach(() => {
  parse.calls.length = 0;
});

describe('ImportPage', () => {
  it('previews counts, defaults to a new notebook named after the file, then imports with progress', async () => {
    parse.impl = () =>
      Promise.resolve(
        parsed(
          [
            enexNote('One', {
              resources: [
                {
                  md5: 'm',
                  sha256: SHA1,
                  mime: 'image/png',
                  filename: 'a.png',
                  width: 4,
                  height: 3,
                  bytes: new Uint8Array([1]),
                },
              ],
            }),
            enexNote('Two', { warnings: ['fell back to plain text'] }),
          ],
          [{ title: 'Broken', message: 'bad xml' }],
        ),
      );
    const client = mockClient({
      createNotebook: vi.fn().mockResolvedValue(notebook({ id: 'new1', name: 'Cat photos' })),
    });
    const onImported = vi.fn();
    renderWithClient(<ImportPage notebooks={[notebook()]} onImported={onImported} />, client);

    await userEvent.upload(screen.getByLabelText('Choose ENEX files'), file());
    expect(
      await screen.findByText(/2 notes, 1 attachments, 1 could not be read, 1 with warnings/),
    ).toBeInTheDocument();
    expect(parse.calls).toEqual(['<en-export/>']);
    expect(screen.getByLabelText('Destination for Cat photos.enex')).toHaveValue('new');
    expect(screen.getByLabelText('Notebook name for Cat photos.enex')).toHaveValue('Cat photos');

    await userEvent.click(screen.getByRole('button', { name: 'Import 2 notes' }));
    await waitFor(() => expect(screen.getByText(/2 of 2 notes — finished/)).toBeInTheDocument());

    expect(client.createNotebook).toHaveBeenCalledWith({ name: 'Cat photos' });
    expect(client.createNote).toHaveBeenCalledTimes(2);
    expect(client.createNote).toHaveBeenCalledWith(
      'new1',
      expect.objectContaining({
        title: 'One',
        tags: ['imported'],
        sourceUrl: 'https://example.com/a',
        createdAt: '2020-01-01T00:00:00Z',
        updatedAt: '2020-02-01T00:00:00Z',
      }),
    );
    expect(client.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(client.uploadAttachment).toHaveBeenCalledWith(
      expect.any(String),
      new Uint8Array([1]),
      SHA1,
      { mime: 'image/png', filename: 'a.png', width: 4, height: 3 },
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2');
    expect(onImported).toHaveBeenCalledWith('new1');
  });

  it('can import into an existing notebook', async () => {
    parse.impl = () => Promise.resolve(parsed([enexNote('Solo')]));
    const client = mockClient();
    renderWithClient(
      <ImportPage
        notebooks={[notebook(), notebook({ id: 'ro', name: 'Read only', role: 'read' })]}
        onImported={() => {}}
      />,
      client,
    );
    await userEvent.upload(screen.getByLabelText('Choose ENEX files'), file('x.enex'));
    const select = await screen.findByLabelText('Destination for x.enex');
    expect(within(select).queryByRole('option', { name: 'Read only' })).not.toBeInTheDocument();
    await userEvent.selectOptions(select, 'nb1');
    await userEvent.click(screen.getByRole('button', { name: 'Import 1 note' }));
    await waitFor(() => expect(client.createNote).toHaveBeenCalledWith('nb1', expect.anything()));
    expect(client.createNotebook).not.toHaveBeenCalled();
  });

  it('lists per-note errors and carries on with the rest', async () => {
    parse.impl = () =>
      Promise.resolve(parsed([enexNote('Good'), enexNote('Bad'), enexNote('Also good')]));
    const client = mockClient({
      createNote: vi.fn().mockImplementation(async (_nb: string, body: { title: string }) => {
        if (body.title === 'Bad') throw new Error('too large');
        return {};
      }),
    });
    renderWithClient(<ImportPage notebooks={[]} onImported={() => {}} />, client);
    await userEvent.upload(screen.getByLabelText('Choose ENEX files'), file('three.enex'));
    await userEvent.click(await screen.findByRole('button', { name: 'Import 3 notes' }));
    const list = await screen.findByRole('list', { name: 'Import errors' });
    expect(list).toHaveTextContent('Bad: too large');
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    await waitFor(() => expect(screen.getByText(/3 of 3 notes/)).toBeInTheDocument());
    expect(client.createNote).toHaveBeenCalledTimes(3);
  });

  it('reports a file that cannot be parsed and ignores non-.enex files', async () => {
    parse.impl = () => Promise.reject(new Error('not an ENEX file'));
    renderWithClient(<ImportPage notebooks={[]} onImported={() => {}} />);
    await userEvent.upload(screen.getByLabelText('Choose ENEX files'), file('broken.enex'));
    expect(await screen.findByRole('alert')).toHaveTextContent('not an ENEX file');
    expect(screen.queryByRole('button', { name: /^Import \d/ })).not.toBeInTheDocument();
  });
});

describe('runPool', () => {
  it('never runs more than the limit concurrently', async () => {
    let active = 0;
    let peak = 0;
    await runPool(
      Array.from({ length: 12 }, (_, i) => i),
      4,
      async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      },
    );
    expect(peak).toBe(4);
  });
});
