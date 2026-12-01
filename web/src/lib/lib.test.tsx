import { sha256Hex } from '@kittennote/core';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authHeaders, getIdToken, setIdToken } from '@/api/auth-token';
import { validateSearch } from '@/router';
import { mockClient, note } from '@/test/mockClient';
import { logoutUrl, signOut } from './auth';
import { displayTitle, formatBytes, formatListDate, renderHighlight } from './format';
import { normaliseHref } from './links';
import { applyTheme, getTheme, nextTheme, setTheme } from './theme';
import { MAX_ATTACHMENT_BYTES, uploadFile } from './upload';

describe('format', () => {
  it('formats byte sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(20 * 1024 * 1024)).toBe('20 MB');
    expect(formatBytes(-1)).toBe('');
  });

  it('shows times for today and dates otherwise', () => {
    const now = new Date('2026-03-10T15:00:00');
    expect(formatListDate('2026-03-10T09:05:00', now)).toBe('09:05');
    expect(formatListDate('2026-01-02T09:05:00', now)).toBe('2 Jan 2026');
    expect(formatListDate('nonsense', now)).toBe('');
  });

  it('turns «» markers into <mark> elements', () => {
    const { container } = render(<p>{renderHighlight('a «whisker» and «paw»')}</p>);
    expect([...container.querySelectorAll('mark')].map((m) => m.textContent)).toEqual([
      'whisker',
      'paw',
    ]);
    expect(container.textContent).toBe('a whisker and paw');
  });

  it('names untitled notes', () => {
    expect(displayTitle('  ')).toBe('Untitled');
    expect(displayTitle('Boots')).toBe('Boots');
  });
});

describe('normaliseHref', () => {
  it('adds https to bare domains and accepts safe schemes', () => {
    expect(normaliseHref('example.com/x')).toBe('https://example.com/x');
    expect(normaliseHref('mailto:a@b.co')).toBe('mailto:a@b.co');
    expect(normaliseHref('#top')).toBe('#top');
  });

  it('refuses javascript:, data: and empty input', () => {
    expect(normaliseHref('javascript:alert(1)')).toBeNull();
    expect(normaliseHref(' JavaScript:alert(1)')).toBeNull();
    expect(normaliseHref('data:text/html,hi')).toBeNull();
    expect(normaliseHref('   ')).toBeNull();
  });
});

describe('theme', () => {
  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
  });

  it('persists the choice and toggles the dark class', () => {
    expect(getTheme()).toBe('system');
    setTheme('dark');
    expect(getTheme()).toBe('dark');
    expect(document.documentElement).toHaveClass('dark');
    setTheme('light');
    expect(document.documentElement).not.toHaveClass('dark');
    setTheme('system');
    expect(getTheme()).toBe('system');
  });

  it('follows the system preference', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    applyTheme('system');
    expect(document.documentElement).toHaveClass('dark');
    vi.unstubAllGlobals();
  });

  it('cycles system → light → dark', () => {
    expect(nextTheme('system')).toBe('light');
    expect(nextTheme('light')).toBe('dark');
    expect(nextTheme('dark')).toBe('system');
  });
});

describe('auth', () => {
  it('builds the Cognito logout URL', () => {
    const url = logoutUrl();
    expect(url).toMatch(/^https:\/\/.+\/logout\?client_id=.*&logout_uri=/);
  });

  it('clears the local session on sign-out', () => {
    const removeUser = vi.fn().mockResolvedValue(undefined);
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { href: '' } });
    signOut({ removeUser } as never);
    expect(removeUser).toHaveBeenCalled();
    expect(window.location.href).toContain('/logout');
    Object.defineProperty(window, 'location', { configurable: true, value: original });
  });

  it('sends the ID token as a bearer header', () => {
    expect(authHeaders()).toEqual({});
    setIdToken('abc');
    expect(getIdToken()).toBe('abc');
    expect(authHeaders()).toEqual({ authorization: 'Bearer abc' });
    setIdToken(undefined);
  });
});

describe('router search validation', () => {
  it('keeps known views and drops junk', () => {
    expect(validateSearch({ v: 'trash', note: 'n1', q: '', zzz: 1 })).toEqual({
      v: 'trash',
      id: undefined,
      note: 'n1',
      q: undefined,
      nb: undefined,
      tag: undefined,
    });
    expect(validateSearch({ v: 'bogus' }).v).toBeUndefined();
  });
});

describe('uploadFile', () => {
  it('hashes the bytes and passes the content hash to the client', async () => {
    const client = mockClient({
      uploadAttachment: vi.fn().mockResolvedValue(note({ version: 9 })),
    });
    const bytes = new Uint8Array([7, 7, 7]);
    const file = new File([bytes], 'a.pdf', { type: 'application/pdf' });
    if (!file.arrayBuffer) file.arrayBuffer = async () => bytes.buffer;
    const out = await uploadFile(client, 'n1', file);
    expect(out.id).toBe(await sha256Hex(bytes));
    expect(out).toMatchObject({ mime: 'application/pdf', filename: 'a.pdf', size: 3 });
    expect(client.uploadAttachment).toHaveBeenCalledWith('n1', bytes, out.id, {
      mime: 'application/pdf',
      filename: 'a.pdf',
    });
  });

  it('rejects files over the 100 MB limit before reading them', async () => {
    const big = { name: 'huge.bin', size: MAX_ATTACHMENT_BYTES + 1 } as File;
    await expect(uploadFile(mockClient(), 'n1', big)).rejects.toThrow(/larger than 100 MB/);
  });
});
