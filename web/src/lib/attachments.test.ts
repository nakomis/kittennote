import { describe, expect, it, vi } from 'vitest';
import { attachmentIdOf, CachingResolver } from './attachments';

describe('CachingResolver (kn-attachment URL resolution)', () => {
  it('fetches once and serves repeat lookups from cache', async () => {
    const fetchUrl = vi.fn().mockResolvedValue('https://s3/x?sig=1');
    const r = new CachingResolver(fetchUrl);
    expect(await r.resolve('abc')).toBe('https://s3/x?sig=1');
    expect(await r.resolve('abc')).toBe('https://s3/x?sig=1');
    expect(fetchUrl).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight request between concurrent callers', async () => {
    const fetchUrl = vi.fn().mockResolvedValue('u');
    const r = new CachingResolver(fetchUrl);
    await Promise.all([r.resolve('abc'), r.resolve('abc')]);
    expect(fetchUrl).toHaveBeenCalledTimes(1);
  });

  it('refreshes after the entry expires', async () => {
    let now = 1000;
    const fetchUrl = vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');
    const r = new CachingResolver(fetchUrl, { ttlMs: 100, now: () => now });
    expect(await r.resolve('abc')).toBe('first');
    now += 99;
    expect(await r.resolve('abc')).toBe('first');
    now += 2;
    expect(await r.resolve('abc')).toBe('second');
  });

  it('refetches after invalidate and does not cache failures', async () => {
    const fetchUrl = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('a')
      .mockResolvedValueOnce('b');
    const r = new CachingResolver(fetchUrl);
    await expect(r.resolve('abc')).rejects.toThrow('boom');
    expect(await r.resolve('abc')).toBe('a');
    r.invalidate('abc');
    expect(await r.resolve('abc')).toBe('b');
  });

  it('extracts ids from kn-attachment URLs only', () => {
    expect(attachmentIdOf('kn-attachment:abc')).toBe('abc');
    expect(attachmentIdOf('https://x/y')).toBeUndefined();
    expect(attachmentIdOf(undefined)).toBeUndefined();
  });
});
