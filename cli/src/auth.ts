/**
 * Authentication shared by the CLI and the MCP server (the MCP imports `kittennote-cli/auth`).
 *
 * - Per-environment config (API URL, Cognito MCP client id, login domain) is resolved from SSM once
 *   by `kittennote login` and cached in ~/.config/kittennote/{env}.json, so every later run — and
 *   the MCP server — needs no AWS access at all.
 * - The Cognito refresh token lives in the macOS Keychain (service `kittennote`,
 *   account `{env}-refresh-token`). ID tokens are obtained by refreshing and cached in memory.
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { KittenNoteClient } from '@kittennote/core';

const execFileAsync = promisify(execFile);

export type Env = 'sandbox' | 'prod';

export const AWS_PROFILES: Record<Env, string> = {
  sandbox: 'nakom.is-sandbox',
  prod: 'nakom.is-admin',
};
export const DEFAULT_REGION = 'eu-west-2';
export const KEYCHAIN_SERVICE = 'kittennote';
export const CALLBACK_PORT = 53682;
export const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/callback`;
export const SCOPES = 'openid email profile';

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export function parseEnv(value: string | undefined): Env {
  if (value === 'sandbox' || value === 'prod') return value;
  throw new AuthError(`Unknown environment "${value ?? ''}": use sandbox or prod`);
}

export interface EnvConfig {
  env: Env;
  /** e.g. https://api.kittennote.sandbox.nakomis.com */
  apiUrl: string;
  /** Cognito app client id for the MCP/CLI client. */
  clientId: string;
  /** Cognito hosted-UI domain, without a scheme. */
  loginDomain: string;
  region: string;
}

export function apiUrlFor(env: Env): string {
  return env === 'prod'
    ? 'https://api.kittennote.nakomis.com'
    : 'https://api.kittennote.sandbox.nakomis.com';
}

export const loginCommandFor = (env: Env): string => `kittennote login --env ${env}`;

export function configPath(env: Env, home: string = homedir()): string {
  return join(home, '.config', 'kittennote', `${env}.json`);
}

export interface ConfigDeps {
  home?: string;
  /** Resolves client id and login domain from SSM. Replaced in tests. */
  fetchSsm?: (env: Env, region: string) => Promise<{ clientId: string; loginDomain: string }>;
}

function isConfig(value: unknown): value is EnvConfig {
  const v = value as Partial<EnvConfig> | null;
  return (
    !!v &&
    typeof v.apiUrl === 'string' &&
    typeof v.clientId === 'string' &&
    typeof v.loginDomain === 'string'
  );
}

/** The cached config, or undefined if `kittennote login` has not been run for this environment. */
export async function readCachedConfig(
  env: Env,
  deps: ConfigDeps = {},
): Promise<EnvConfig | undefined> {
  try {
    const parsed = JSON.parse(await readFile(configPath(env, deps.home), 'utf8'));
    return isConfig(parsed) ? { ...parsed, env } : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the cache, or resolves from SSM (needs AWS credentials) and writes the cache. */
export async function resolveConfig(
  env: Env,
  deps: ConfigDeps & { refresh?: boolean } = {},
): Promise<EnvConfig> {
  if (!deps.refresh) {
    const cached = await readCachedConfig(env, deps);
    if (cached) return cached;
  }
  const region = process.env.AWS_REGION ?? DEFAULT_REGION;
  const ssm = await (deps.fetchSsm ?? fetchSsmConfig)(env, region);
  const config: EnvConfig = {
    env,
    apiUrl: apiUrlFor(env),
    clientId: ssm.clientId,
    loginDomain: ssm.loginDomain.replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    region,
  };
  const path = configPath(env, deps.home);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return config;
}

async function fetchSsmConfig(
  env: Env,
  region: string,
): Promise<{ clientId: string; loginDomain: string }> {
  // Imported lazily so the MCP server never loads the AWS SDK.
  const { SSMClient, GetParametersCommand } = await import('@aws-sdk/client-ssm');
  const client = new SSMClient({ region, profile: AWS_PROFILES[env] });
  const names = {
    clientId: `/kittennote/${env}/cognito/mcp-client-id`,
    loginDomain: `/kittennote/${env}/cognito/login-domain`,
  };
  const out = await client.send(new GetParametersCommand({ Names: Object.values(names) }));
  const byName = new Map((out.Parameters ?? []).map((p) => [p.Name, p.Value]));
  const clientId = byName.get(names.clientId);
  const loginDomain = byName.get(names.loginDomain);
  if (!clientId || !loginDomain) {
    throw new AuthError(
      `SSM parameters not found: ${Object.values(names)
        .filter((n) => !byName.get(n))
        .join(', ')}`,
    );
  }
  return { clientId, loginDomain };
}

// ── Keychain ──────────────────────────────────────────────────────────────

export interface Keychain {
  get(env: Env): Promise<string | undefined>;
  set(env: Env, token: string): Promise<void>;
}

const account = (env: Env): string => `${env}-refresh-token`;

export const macKeychain: Keychain = {
  async get(env) {
    try {
      const { stdout } = await execFileAsync('security', [
        'find-generic-password',
        '-s',
        KEYCHAIN_SERVICE,
        '-a',
        account(env),
        '-w',
      ]);
      return stdout.trim() || undefined;
    } catch {
      return undefined;
    }
  },
  async set(env, token) {
    await execFileAsync('security', [
      'add-generic-password',
      '-U',
      '-s',
      KEYCHAIN_SERVICE,
      '-a',
      account(env),
      '-w',
      token,
    ]);
  },
};

// ── Tokens ────────────────────────────────────────────────────────────────

export interface TokenSet {
  idToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Present when Cognito issued a new refresh token (it normally does not on refresh). */
  refreshToken?: string;
}

interface TokenResponse {
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function postToken(
  config: Pick<EnvConfig, 'loginDomain'>,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
  now: number,
): Promise<{ tokens: TokenSet; refreshToken?: string }> {
  const res = await fetchImpl(`https://${config.loginDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !body.id_token) {
    throw new AuthError(
      `Cognito token request failed (${res.status}${body.error ? `: ${body.error}` : ''})`,
    );
  }
  return {
    tokens: {
      idToken: body.id_token,
      expiresAt: now + (body.expires_in ?? 3600) * 1000,
      refreshToken: body.refresh_token,
    },
    refreshToken: body.refresh_token,
  };
}

/** Exchanges a refresh token for a fresh ID token. */
export async function refreshIdToken(
  config: Pick<EnvConfig, 'loginDomain' | 'clientId'>,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<TokenSet> {
  const { tokens } = await postToken(
    config,
    { grant_type: 'refresh_token', client_id: config.clientId, refresh_token: refreshToken },
    fetchImpl,
    now,
  );
  return tokens;
}

/** Completes the authorisation-code flow. Returns tokens including the refresh token. */
export async function exchangeCode(
  config: Pick<EnvConfig, 'loginDomain' | 'clientId'>,
  code: string,
  verifier: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<TokenSet> {
  const { tokens } = await postToken(
    config,
    {
      grant_type: 'authorization_code',
      client_id: config.clientId,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    },
    fetchImpl,
    now,
  );
  if (!tokens.refreshToken) throw new AuthError('Cognito did not return a refresh token');
  return tokens;
}

export interface TokenProviderDeps {
  keychain?: Keychain;
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * A `getToken` function for KittenNoteClient. Refreshes lazily, caches the ID token until a minute
 * before it expires, and says how to log in when there is no refresh token.
 */
export function createTokenProvider(
  config: EnvConfig,
  deps: TokenProviderDeps = {},
): () => Promise<string> {
  const keychain = deps.keychain ?? macKeychain;
  const now = deps.now ?? Date.now;
  let cached: TokenSet | undefined;
  let inflight: Promise<string> | undefined;

  const refresh = async (): Promise<string> => {
    const refreshToken = await keychain.get(config.env);
    if (!refreshToken) {
      throw new AuthError(
        `Not logged in to KittenNote ${config.env}. Run \`${loginCommandFor(config.env)}\`.`,
      );
    }
    try {
      cached = await refreshIdToken(config, refreshToken, deps.fetch ?? fetch, now());
    } catch (err) {
      throw new AuthError(
        `${err instanceof Error ? err.message : String(err)}. Run \`${loginCommandFor(config.env)}\` to sign in again.`,
      );
    }
    if (cached.refreshToken && cached.refreshToken !== refreshToken)
      await keychain.set(config.env, cached.refreshToken);
    return cached.idToken;
  };

  return async () => {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.idToken;
    inflight ??= refresh().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
}

export interface ClientDeps extends TokenProviderDeps {
  fetch?: typeof fetch;
}

/** A KittenNoteClient for an environment, using only cached config and the keychain. */
export function createClientFromConfig(config: EnvConfig, deps: ClientDeps = {}): KittenNoteClient {
  return new KittenNoteClient({
    baseUrl: config.apiUrl,
    getToken: createTokenProvider(config, deps),
    fetch: deps.fetch,
  });
}
