import type { Doc } from '@kittennote/core';
import type { AttachmentResolver } from '@/lib/attachments';
import { DEFAULT_TTL_MS } from '@/lib/attachments';

/** Messages the editor posts to the Swift host (see BRIDGE.md). */
export type OutgoingMessage =
  | { type: 'ready' }
  | { type: 'change'; doc: Doc; plainText: string }
  | { type: 'requestAttachment'; id: string }
  | { type: 'pickAttachment' }
  | { type: 'openLink'; href: string }
  | { type: 'height'; height: number };

export type Post = (message: OutgoingMessage) => void;

export interface InsertAttachmentArgs {
  id: string;
  mime: string;
  filename: string;
  width?: number;
  height?: number;
  size?: number;
}

/** The global the Swift host calls into. */
export interface KittenNoteHostApi {
  setDoc(doc: Doc, options?: { readOnly?: boolean }): void;
  setAttachmentUrl(id: string, url: string): void;
  insertAttachment(args: InsertAttachmentArgs): void;
  focus(): void;
  exec(command: string | { name: string; arg?: string }): void;
}

declare global {
  interface Window {
    kittennote?: KittenNoteHostApi;
    webkit?: { messageHandlers?: { kittennote?: { postMessage(message: unknown): void } } };
  }
}

/** Posts to `window.webkit.messageHandlers.kittennote` when running inside a WKWebView. */
export const postToHost: Post = (message) => {
  window.webkit?.messageHandlers?.kittennote?.postMessage(message);
};

/**
 * Attachment URLs come from the host: `resolve` asks (`requestAttachment`) and waits for the
 * host to answer with `window.kittennote.setAttachmentUrl(id, url)`.
 */
export class BridgeResolver implements AttachmentResolver {
  private readonly post: Post;
  private readonly cache = new Map<string, { url: string; expires: number }>();
  private readonly waiting = new Map<
    string,
    { promise: Promise<string>; resolve: (u: string) => void }
  >();

  constructor(post: Post) {
    this.post = post;
  }

  resolve(id: string): Promise<string> {
    const hit = this.cache.get(id);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.url);
    const pending = this.waiting.get(id);
    if (pending) return pending.promise;
    let resolve!: (u: string) => void;
    const promise = new Promise<string>((r) => {
      resolve = r;
    });
    this.waiting.set(id, { promise, resolve });
    this.post({ type: 'requestAttachment', id });
    return promise;
  }

  invalidate(id: string): void {
    this.cache.delete(id);
  }

  setUrl(id: string, url: string): void {
    this.cache.set(id, { url, expires: Date.now() + DEFAULT_TTL_MS });
    this.waiting.get(id)?.resolve(url);
    this.waiting.delete(id);
  }
}
