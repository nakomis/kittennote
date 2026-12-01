/**
 * Resolves `kn-attachment:<sha256>` ids to loadable URLs. Presigned GETs last 15 minutes, so
 * results are cached for slightly less and refreshed on demand.
 */
export interface AttachmentResolver {
  resolve(id: string): Promise<string>;
  /** Forget a cached URL (e.g. the image failed to load because it expired). */
  invalidate(id: string): void;
}

export const DEFAULT_TTL_MS = 14 * 60 * 1000;

interface Entry {
  url: string;
  expires: number;
}

export class CachingResolver implements AttachmentResolver {
  private readonly fetchUrl: (id: string) => Promise<string>;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(
    fetchUrl: (id: string) => Promise<string>,
    options: { ttlMs?: number; now?: () => number } = {},
  ) {
    this.fetchUrl = fetchUrl;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  resolve(id: string): Promise<string> {
    const hit = this.cache.get(id);
    if (hit && hit.expires > this.now()) return Promise.resolve(hit.url);
    const pending = this.inflight.get(id);
    if (pending) return pending;
    const request = this.fetchUrl(id)
      .then((url) => {
        this.cache.set(id, { url, expires: this.now() + this.ttlMs });
        return url;
      })
      .finally(() => this.inflight.delete(id));
    this.inflight.set(id, request);
    return request;
  }

  invalidate(id: string): void {
    this.cache.delete(id);
  }
}

export function attachmentIdOf(src: unknown): string | undefined {
  return typeof src === 'string' && src.startsWith('kn-attachment:')
    ? src.slice('kn-attachment:'.length)
    : undefined;
}
