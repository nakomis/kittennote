import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Keychain } from './auth';
import { buildAuthorizeUrl, generatePkce, login, waitForCallback } from './login';

let nextPort = 54_100 + Math.floor(Math.random() * 500);
const port = () => nextPort++;

describe('PKCE', () => {
  it('derives an S256 challenge from the verifier', () => {
    const { verifier, challenge } = generatePkce();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  });

  it('builds the authorise url', () => {
    const url = new URL(
      buildAuthorizeUrl({ loginDomain: 'auth.example.test', clientId: 'cid' }, 'CH', 'ST'),
    );
    expect(url.origin).toBe('https://auth.example.test');
    expect(url.pathname).toBe('/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'cid',
      redirect_uri: 'http://localhost:53682/callback',
      scope: 'openid email profile',
      code_challenge: 'CH',
      code_challenge_method: 'S256',
      state: 'ST',
    });
  });
});

describe('waitForCallback', () => {
  it('resolves with the code and ignores requests with the wrong state', async () => {
    const p = port();
    const cb = waitForCallback('GOOD', { port: p });
    await cb.ready;
    expect((await fetch(`http://127.0.0.1:${p}/callback?code=evil&state=BAD`)).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${p}/other`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${p}/callback?state=GOOD`)).status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${p}/callback?code=CODE&state=GOOD`)).status).toBe(200);
    expect(await cb.code).toBe('CODE');
  });

  it('rejects when Cognito reports an error', async () => {
    const p = port();
    const cb = waitForCallback('S', { port: p });
    await cb.ready;
    await fetch(`http://127.0.0.1:${p}/callback?error=access_denied&state=S`);
    await expect(cb.code).rejects.toThrow(/access_denied/);
  });

  it('times out', async () => {
    const cb = waitForCallback('S', { port: port(), timeoutMs: 20 });
    await cb.ready;
    await expect(cb.code).rejects.toThrow(/Timed out/);
  });
});

describe('login', () => {
  it('runs the whole flow and stores the refresh token', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kn-login-'));
    const p = port();
    let stored: string | undefined;
    const keychain: Keychain = {
      get: async () => stored,
      set: async (_e, t) => {
        stored = t;
      },
    };
    const tokenFetch = vi.fn(
      async () => new Response(JSON.stringify({ id_token: 'ID', refresh_token: 'RT' })),
    );
    const logs: string[] = [];

    await login('sandbox', {
      home,
      port: p,
      keychain,
      fetch: tokenFetch as typeof fetch,
      fetchSsm: async () => ({ clientId: 'cid', loginDomain: 'auth.example.test' }),
      log: (l) => logs.push(l),
      open: (url) => {
        const state = new URL(url).searchParams.get('state');
        void fetch(`http://127.0.0.1:${p}/callback?code=THECODE&state=${state}`);
      },
    });

    expect(stored).toBe('RT');
    const body = new URLSearchParams(
      (tokenFetch.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.get('code')).toBe('THECODE');
    expect(logs.join('\n')).toContain('Signed in');
  });

  it('falls back to the cached config when SSM is unavailable', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kn-login-'));
    const { resolveConfig } = await import('./auth');
    await resolveConfig('prod', {
      home,
      fetchSsm: async () => ({ clientId: 'cached', loginDomain: 'auth.example.test' }),
    });
    const p = port();
    let stored: string | undefined;
    const logs: string[] = [];
    await login('prod', {
      home,
      port: p,
      keychain: {
        get: async () => stored,
        set: async (_e, t) => {
          stored = t;
        },
      },
      fetch: (async () =>
        new Response(JSON.stringify({ id_token: 'ID', refresh_token: 'RT2' }))) as typeof fetch,
      fetchSsm: async () => {
        throw new Error('no credentials');
      },
      log: (l) => logs.push(l),
      open: (url) => {
        const u = new URL(url);
        expect(u.searchParams.get('client_id')).toBe('cached');
        void fetch(`http://127.0.0.1:${p}/callback?code=C&state=${u.searchParams.get('state')}`);
      },
    });
    expect(stored).toBe('RT2');
    expect(logs.some((l) => l.includes('using cached config'))).toBe(true);
  });

  it('fails when SSM is unavailable and nothing is cached', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kn-login-'));
    await expect(
      login('sandbox', {
        home,
        fetchSsm: async () => {
          throw new Error('no credentials');
        },
        log: () => undefined,
      }),
    ).rejects.toThrow('no credentials');
  });
});
