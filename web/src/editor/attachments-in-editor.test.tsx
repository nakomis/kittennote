import { sha256Hex } from '@kittennote/core';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditorContent } from '@tiptap/react';
import { describe, expect, it, vi } from 'vitest';
import { NoteEditor } from '@/components/NoteEditor';
import type { AttachmentResolver } from '@/lib/attachments';
import { mockClient, note, notebook, renderWithClient, SHA } from '@/test/mockClient';
import { insertAttachment } from './commands';
import { useKittenEditor } from './useKittenEditor';

function Harness({
  resolver,
  doc,
  onOpenFile,
}: {
  resolver: AttachmentResolver;
  doc: object;
  onOpenFile?: (a: { href: string; filename: string; mime: string; size: number }) => void;
}) {
  const editor = useKittenEditor({
    content: doc as never,
    editable: true,
    resolver,
    onOpenFile,
  });
  return <EditorContent editor={editor} />;
}

const imageDoc = {
  type: 'doc',
  content: [{ type: 'image', attrs: { src: `kn-attachment:${SHA}`, alt: 'Boots' } }],
};

describe('image node view', () => {
  it('resolves kn-attachment: sources to presigned URLs', async () => {
    const resolver = {
      resolve: vi.fn().mockResolvedValue('https://s3/signed'),
      invalidate: vi.fn(),
    };
    render(<Harness resolver={resolver} doc={imageDoc} />);
    const img = await screen.findByAltText('Boots');
    expect(img).toHaveAttribute('src', 'https://s3/signed');
    expect(resolver.resolve).toHaveBeenCalledWith(SHA);
  });

  it('refreshes an expired URL once when the image fails to load', async () => {
    const resolver = {
      resolve: vi
        .fn()
        .mockResolvedValueOnce('https://s3/expired')
        .mockResolvedValueOnce('https://s3/fresh'),
      invalidate: vi.fn(),
    };
    render(<Harness resolver={resolver} doc={imageDoc} />);
    const img = await screen.findByAltText('Boots');
    fireEvent.error(img);
    await waitFor(() =>
      expect(screen.getByAltText('Boots')).toHaveAttribute('src', 'https://s3/fresh'),
    );
    expect(resolver.invalidate).toHaveBeenCalledWith(SHA);
    // A second failure gives up rather than looping.
    fireEvent.error(screen.getByAltText('Boots'));
    expect(await screen.findByText(/Image unavailable/)).toBeInTheDocument();
    expect(resolver.resolve).toHaveBeenCalledTimes(2);
  });

  it('shows a placeholder when resolving fails', async () => {
    const resolver = { resolve: vi.fn().mockRejectedValue(new Error('404')), invalidate: vi.fn() };
    render(<Harness resolver={resolver} doc={imageDoc} />);
    expect(await screen.findByText(/Image unavailable/)).toBeInTheDocument();
  });

  it('renders ordinary https images directly and refuses javascript: sources', async () => {
    const resolver = { resolve: vi.fn(), invalidate: vi.fn() };
    render(
      <Harness
        resolver={resolver}
        doc={{
          type: 'doc',
          content: [
            { type: 'image', attrs: { src: 'https://example.com/a.png', alt: 'web' } },
            { type: 'image', attrs: { src: 'javascript:alert(1)', alt: 'evil' } },
          ],
        }}
      />,
    );
    expect(await screen.findByAltText('web')).toHaveAttribute('src', 'https://example.com/a.png');
    expect(screen.queryByAltText('evil')).not.toBeInTheDocument();
    expect(resolver.resolve).not.toHaveBeenCalled();
  });
});

describe('file chip', () => {
  it('renders filename and size and reports clicks', async () => {
    const onOpenFile = vi.fn();
    const attrs = {
      href: `kn-attachment:${SHA}`,
      filename: 'manual.pdf',
      mime: 'application/pdf',
      size: 3 * 1024 * 1024,
    };
    render(
      <Harness
        resolver={{ resolve: vi.fn(), invalidate: vi.fn() }}
        doc={{ type: 'doc', content: [{ type: 'fileAttachment', attrs }] }}
        onOpenFile={onOpenFile}
      />,
    );
    const chip = await screen.findByRole('button', { name: /manual\.pdf/ });
    expect(chip).toHaveTextContent('3.0 MB');
    await userEvent.click(chip);
    expect(onOpenFile).toHaveBeenCalledWith(attrs);
  });
});

describe('uploading from the editor', () => {
  const handlers = () => ({
    writableNotebooks: [notebook()],
    tagSuggestions: [],
    onOpenNote: vi.fn(),
    onChanged: vi.fn(),
    onTrashed: vi.fn(),
  });

  it('hashes a picked image, uploads it, and inserts a kn-attachment node', async () => {
    const client = mockClient();
    renderWithClient(<NoteEditor note={note()} access="owner" {...handlers()} />, client);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const file = new File([bytes], 'cat.png', { type: 'image/png' });
    // jsdom's File lacks arrayBuffer in some versions; make sure it works either way.
    if (!file.arrayBuffer) file.arrayBuffer = async () => bytes.buffer;
    await userEvent.upload(screen.getByLabelText('Attach files'), file);

    const expected = await sha256Hex(bytes);
    await waitFor(() => expect(client.uploadAttachment).toHaveBeenCalled());
    const [noteId, sent, sha, meta] = client.uploadAttachment.mock.calls[0];
    expect(noteId).toBe('n1');
    expect(sha).toBe(expected);
    expect(new Uint8Array(sent as Uint8Array)).toEqual(bytes);
    expect(meta).toMatchObject({ mime: 'image/png', filename: 'cat.png' });

    // The inserted node references the content hash, and the image resolves through the API.
    await waitFor(() => expect(client.attachmentUrl).toHaveBeenCalledWith('n1', expected));
    expect(await screen.findByAltText('cat.png')).toBeInTheDocument();
  });

  it('opens a PDF chip in a sandboxed viewer without allow-same-origin', async () => {
    const client = mockClient({
      attachmentUrl: vi.fn().mockResolvedValue('https://s3/manual.pdf?sig=1'),
    });
    renderWithClient(
      <NoteEditor
        note={note({
          doc: {
            type: 'doc',
            content: [
              {
                type: 'fileAttachment',
                attrs: {
                  href: `kn-attachment:${SHA}`,
                  filename: 'manual.pdf',
                  mime: 'application/pdf',
                  size: 10,
                },
              },
            ],
          },
        })}
        access="owner"
        {...handlers()}
      />,
      client,
    );
    await userEvent.click(await screen.findByRole('button', { name: /manual\.pdf/ }));
    await waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
    const frame = document.querySelector('iframe') as HTMLIFrameElement;
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toMatch(/allow-same-origin/);
    expect(frame).toHaveAttribute('src', 'https://s3/manual.pdf?sig=1');
    await userEvent.click(screen.getByRole('button', { name: 'Close viewer' }));
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('shows upload failures', async () => {
    const client = mockClient({
      uploadAttachment: vi.fn().mockRejectedValue(new Error('S3 said no')),
    });
    renderWithClient(<NoteEditor note={note()} access="owner" {...handlers()} />, client);
    const file = new File([new Uint8Array([9])], 'x.bin');
    if (!file.arrayBuffer) file.arrayBuffer = async () => new Uint8Array([9]).buffer;
    await userEvent.upload(screen.getByLabelText('Attach files'), file);
    expect(await screen.findByRole('alert')).toHaveTextContent('x.bin: S3 said no');
  });
});

const stubResolver = { resolve: () => Promise.resolve('u'), invalidate: () => {} };

function Capture({ holder }: { holder: { editor: ReturnType<typeof useKittenEditor> } }) {
  const editor = useKittenEditor({ editable: true, resolver: stubResolver });
  holder.editor = editor;
  return <EditorContent editor={editor} />;
}

describe('insertAttachment', () => {
  it('inserts both an image and a file chip, keeping the first', async () => {
    const captured: { editor: ReturnType<typeof useKittenEditor> } = { editor: null };
    render(<Capture holder={captured} />);
    await waitFor(() => expect(captured.editor).not.toBeNull());
    act(() => {
      insertAttachment(captured.editor as never, {
        id: SHA,
        mime: 'image/jpeg',
        filename: 'a.jpg',
      });
      insertAttachment(captured.editor as never, {
        id: 'b'.repeat(64),
        mime: 'text/plain',
        filename: 'b.txt',
        size: 5,
      });
    });
    const json = JSON.stringify((captured.editor as unknown as { getJSON(): unknown }).getJSON());
    expect(json).toContain(`kn-attachment:${SHA}`);
    expect(json).toContain('fileAttachment');
    expect(json).toContain('b.txt');
  });
});
