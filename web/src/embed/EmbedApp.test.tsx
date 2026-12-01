import type { Doc } from '@kittennote/core';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHA } from '@/test/mockClient';
import type { KittenNoteHostApi, OutgoingMessage } from './bridge';
import { BridgeResolver } from './bridge';
import { CHANGE_DEBOUNCE_MS, EmbedApp } from './EmbedApp';

const doc = (text: string): Doc => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

function setup(props: { toolbar?: boolean } = {}) {
  const post = vi.fn<(m: OutgoingMessage) => void>();
  const target = {} as Window;
  const view = render(<EmbedApp post={post} target={target} {...props} />);
  const host = () => target.kittennote as KittenNoteHostApi;
  return { post, target, host, ...view };
}

const types = (post: ReturnType<typeof setup>['post']) => post.mock.calls.map(([m]) => m.type);

describe('embed bridge', () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());

  it('installs window.kittennote and announces ready', async () => {
    const { post, host } = setup();
    await waitFor(() => expect(host()).toBeDefined());
    expect(post).toHaveBeenCalledWith({ type: 'ready' });
    for (const fn of ['setDoc', 'setAttachmentUrl', 'insertAttachment', 'focus', 'exec'] as const) {
      expect(typeof host()[fn]).toBe('function');
    }
  });

  it('setDoc loads content silently; an edit then posts one debounced change with doc and plainText', async () => {
    const { post, host } = setup();
    await waitFor(() => expect(host()).toBeDefined());

    act(() => host().setDoc(doc('Hello cats'), { readOnly: false }));
    expect(screen.getByText('Hello cats')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(CHANGE_DEBOUNCE_MS * 2));
    expect(types(post)).not.toContain('change');

    act(() => host().exec('horizontalRule'));
    act(() => host().exec({ name: 'bold' }));
    expect(types(post)).not.toContain('change'); // still debouncing
    await act(async () => vi.advanceTimersByTimeAsync(CHANGE_DEBOUNCE_MS));

    const changes = post.mock.calls.map(([m]) => m).filter((m) => m.type === 'change');
    expect(changes).toHaveLength(1);
    const change = changes[0] as Extract<OutgoingMessage, { type: 'change' }>;
    expect(change.plainText).toContain('Hello cats');
    expect(change.doc.type).toBe('doc');
    expect(JSON.stringify(change.doc)).toContain('horizontalRule');
  });

  it('setDoc with readOnly makes the editor non-editable', async () => {
    const { host } = setup();
    await waitFor(() => expect(host()).toBeDefined());
    act(() => host().setDoc(doc('Locked'), { readOnly: true }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute(
        'contenteditable',
        'false',
      ),
    );
    act(() => host().setDoc(doc('Open'), {}));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveAttribute(
        'contenteditable',
        'true',
      ),
    );
  });

  it('asks the host for attachment URLs and renders them when supplied', async () => {
    const { post, host } = setup();
    await waitFor(() => expect(host()).toBeDefined());
    act(() =>
      host().setDoc({
        type: 'doc',
        content: [{ type: 'image', attrs: { src: `kn-attachment:${SHA}`, alt: 'cat' } }],
      }),
    );
    await waitFor(() => expect(post).toHaveBeenCalledWith({ type: 'requestAttachment', id: SHA }));
    expect(post.mock.calls.filter(([m]) => m.type === 'requestAttachment')).toHaveLength(1);
    act(() => host().setAttachmentUrl(SHA, 'file:///cache/cat.jpg'));
    const img = await screen.findByAltText('cat');
    expect(img).toHaveAttribute('src', 'file:///cache/cat.jpg');
  });

  it('insertAttachment adds an image or a file chip, and chips post openLink when tapped', async () => {
    const { post, host } = setup();
    await waitFor(() => expect(host()).toBeDefined());
    act(() =>
      host().insertAttachment({
        id: SHA,
        mime: 'image/png',
        filename: 'a.png',
        width: 10,
        height: 10,
      }),
    );
    act(() =>
      host().insertAttachment({
        id: 'b'.repeat(64),
        mime: 'application/pdf',
        filename: 'doc.pdf',
        size: 2048,
      }),
    );
    const chip = await screen.findByRole('button', { name: /doc\.pdf/ });
    act(() => chip.click());
    expect(post).toHaveBeenCalledWith({
      type: 'openLink',
      href: `kn-attachment:${'b'.repeat(64)}`,
    });
    await act(async () => vi.advanceTimersByTimeAsync(CHANGE_DEBOUNCE_MS));
    const change = post.mock.calls.map(([m]) => m).find((m) => m.type === 'change') as Extract<
      OutgoingMessage,
      { type: 'change' }
    >;
    expect(change.plainText).toContain('a.png');
    expect(change.plainText).toContain('doc.pdf');
  });

  it('exec link validates the href; unsafe schemes are ignored', async () => {
    const { host } = setup();
    await waitFor(() => expect(host()).toBeDefined());
    act(() => host().setDoc(doc('click me')));
    act(() => host().focus());
    act(() => host().exec('selectAll'));
    act(() => host().exec({ name: 'link', arg: 'javascript:alert(1)' }));
    expect(document.querySelector('a[href^="javascript"]')).toBeNull();
  });

  it('removes window.kittennote on unmount', async () => {
    const { host, unmount, target } = setup();
    await waitFor(() => expect(host()).toBeDefined());
    unmount();
    expect(target.kittennote).toBeUndefined();
  });

  it('posts pickAttachment from the optional toolbar', async () => {
    const { post } = setup({ toolbar: true });
    const attach = await screen.findByRole('button', { name: /attach file or image/i });
    act(() => attach.click());
    expect(post).toHaveBeenCalledWith({ type: 'pickAttachment' });
  });

  it('reports its height', async () => {
    const { post } = setup();
    await waitFor(() => expect(types(post)).toContain('height'));
  });
});

describe('BridgeResolver', () => {
  it('serves cached URLs without asking the host again', async () => {
    const post = vi.fn();
    const r = new BridgeResolver(post);
    const first = r.resolve('x');
    r.setUrl('x', 'u1');
    expect(await first).toBe('u1');
    expect(await r.resolve('x')).toBe('u1');
    expect(post).toHaveBeenCalledTimes(1);
    r.invalidate('x');
    void r.resolve('x');
    expect(post).toHaveBeenCalledTimes(2);
  });
});
