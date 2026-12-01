import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthError,
  apiUrlFor,
  configPath,
  createClientFromConfig,
  createTokenProvider,
  type EnvConfig,
  exchangeCode,
  type Keychain,
  parseEnv,
  readCachedConfig,
  refreshIdToken,
  resolveConfig,
} from './auth';

const config: EnvConfig = {
  env: 'sandbox',
  apiUrl: 'https://api.example.test',
  clientId: 'client123',
  loginDomain: 'login.example.test',
  region: 'eu-west-2',
};

function memoryKeychain(initial?: string): Keychain & { token?: string } {
  const kc = {
    token: initial,
    get: async () => kc.token,
    set: async (_env: string, token: string) => {
      kc.token = token;
    },
  };
  return kc;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('config', () => {
  it('parses environments', () => {
    expect(parseEnv('sandbox')).toBe('sandbox');
    expect(parseEnv('prod')).toBe('prod');
    expect(() => parseEnv('staging')).toThrow(AuthError);
    expect(() => parseEnv(undefined)).toThrow(/sandbox or prod/);
  });

  it('derives api urls', () => {
    expect(apiUrlFor('sandbox')).toBe('https://api.kittennote.sandbox.nakomis.com');
    expect(apiUrlFor('prod')).toBe('https://api.kittennote.nakomis.com');
  });

  it('resolves from SSM once, caches to disk and then needs no AWS', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kn-home-'));
    const fetchSsm = vi.fn(async () => ({
      clientId: 'abc',
      loginDomain: 'https://auth.example.test/',
    }));
    expect(await readCachedConfig('sandbox', { home })).toBeUndefined();

    const first = await resolveConfig('sandbox', { home, fetchSsm });
    expect(first).toMatchObject({
      env: 'sandbox',
      clientId: 'abc',
      loginDomain: 'auth.example.test',
      apiUrl: 'https://api.kittennote.sandbox.nakomis.com',
    });
    expect((await stat(configPath('sandbox', home))).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(configPath('sandbox', home), 'utf8')).clientId).toBe('abc');

    const second = await resolveConfig('sandbox', { home, fetchSsm });
    expect(second).toEqual(first);
    expect(fetchSsm).toHaveBeenCalledTimes(1);

    await resolveConfig('sandbox', { home, fetchSsm, refresh: true });
    expect(fetchSsm).toHaveBeenCalledTimes(2);
  });

  it('ignores a corrupt cache file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kn-home-'));
    const fetchSsm = async () => ({ clientId: 'x', loginDomain: 'd' });
    await resolveConfig('prod', { home, fetchSsm });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(configPath('prod', home), '{"nope":true}');
    expect(await readCachedConfig('prod', { home })).toBeUndefined();
    await writeFile(configPath('prod', home), 'not json');
    expect(await readCachedConfig('prod', { home })).toBeUndefined();
  });
});

describe('token endpoint', () => {
  it('refreshes an id token', async () => {
    const fetchMock = vi.fn(async () => json({ id_token: 'ID', expires_in: 600 }));
    const tokens = await refreshIdToken(config, 'REFRESH', fetchMock as typeof fetch, 1_000);
    expect(tokens).toMatchObject({ idToken: 'ID', expiresAt: 601_000 });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://login.example.test/oauth2/token');
    expect(new URLSearchParams(init.body as string).get('grant_type')).toBe('refresh_token');
    expect(new URLSearchParams(init.body as string).get('refresh_token')).toBe('REFRESH');
  });

  it('reports Cognito errors', async () => {
    const f = async () => json({ error: 'invalid_grant' }, 400);
    await expect(refreshIdToken(config, 'x', f as typeof fetch)).rejects.toThrow(/invalid_grant/);
  });

  it('exchanges an authorisation code and insists on a refresh token', async () => {
    const ok = vi.fn(async () => json({ id_token: 'ID', refresh_token: 'RT' }));
    const tokens = await exchangeCode(config, 'CODE', 'VERIFIER', ok as typeof fetch);
    expect(tokens.refreshToken).toBe('RT');
    const body = new URLSearchParams(
      (ok.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
    );
    expect(body.get('code_verifier')).toBe('VERIFIER');
    expect(body.get('redirect_uri')).toBe('http://localhost:53682/callback');

    const noRefresh = async () => json({ id_token: 'ID' });
    await expect(exchangeCode(config, 'c', 'v', noRefresh as typeof fetch)).rejects.toThrow(
      /refresh token/,
    );
  });
});

describe('token provider', () => {
  it('tells the user to log in when there is no refresh token', async () => {
    const provider = createTokenProvider(config, {
      keychain: memoryKeychain(),
      fetch: vi.fn() as never,
    });
    await expect(provider()).rejects.toThrow('kittennote login --env sandbox');
  });

  it('caches the id token until shortly before expiry, then refreshes', async () => {
    let now = 0;
    const fetchMock = vi.fn(async () =>
      json({ id_token: `ID${fetchMock.mock.calls.length}`, expires_in: 3600 }),
    );
    const provider = createTokenProvider(config, {
      keychain: memoryKeychain('RT'),
      fetch: fetchMock as typeof fetch,
      now: () => now,
    });
    expect(await provider()).toBe('ID1');
    now = 3_000_000;
    expect(await provider()).toBe('ID1');
    now = 3_550_000;
    expect(await provider()).toBe('ID2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shares one refresh between concurrent callers', async () => {
    const fetchMock = vi.fn(async () => json({ id_token: 'ID', expires_in: 3600 }));
    const provider = createTokenProvider(config, {
      keychain: memoryKeychain('RT'),
      fetch: fetchMock as typeof fetch,
    });
    const results = await Promise.all([provider(), provider(), provider()]);
    expect(results).toEqual(['ID', 'ID', 'ID']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stores a rotated refresh token', async () => {
    const kc = memoryKeychain('OLD');
    const f = async () => json({ id_token: 'ID', refresh_token: 'NEW' });
    await createTokenProvider(config, { keychain: kc, fetch: f as typeof fetch })();
    expect(kc.token).toBe('NEW');
  });

  it('points at login when the refresh token is rejected', async () => {
    const f = async () => json({ error: 'invalid_grant' }, 400);
    const provider = createTokenProvider(config, {
      keychain: memoryKeychain('RT'),
      fetch: f as typeof fetch,
    });
    await expect(provider()).rejects.toThrow(/Run `kittennote login --env sandbox`/);
  });

  it('builds a client that sends the refreshed id token', async () => {
    const calls: { url: string; auth: string | null }[] = [];
    const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/oauth2/token')) return json({ id_token: 'ID', expires_in: 3600 });
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return json({ id: 'u', email: 'a@b.c' });
    });
    const client = createClientFromConfig(config, {
      keychain: memoryKeychain('RT'),
      fetch: f as typeof fetch,
    });
    await client.me();
    expect(calls).toEqual([{ url: 'https://api.example.test/me', auth: 'Bearer ID' }]);
  });
});
