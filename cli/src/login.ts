/** `kittennote login`: Cognito authorisation-code flow with PKCE, via the browser. */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  AuthError,
  CALLBACK_PORT,
  type ConfigDeps,
  type Env,
  type EnvConfig,
  exchangeCode,
  type Keychain,
  macKeychain,
  REDIRECT_URI,
  readCachedConfig,
  resolveConfig,
  SCOPES,
} from './auth';

const b64url = (buf: Buffer): string => buf.toString('base64url');

export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

export function buildAuthorizeUrl(
  config: Pick<EnvConfig, 'loginDomain' | 'clientId'>,
  challenge: string,
  state: string,
): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  return `https://${config.loginDomain}/oauth2/authorize?${params}`;
}

const PAGE = (message: string): string =>
  `<!doctype html><meta charset="utf-8"><title>KittenNote</title><body style="font-family:system-ui;margin:3rem"><h2>${message}</h2><p>You can close this tab.</p>`;

/**
 * Listens for the redirect from Cognito and resolves with the authorisation code. The `state`
 * must match; anything else is answered 400 and ignored (so a stray request cannot cancel login).
 */
export function waitForCallback(
  expectedState: string,
  opts: { port?: number; timeoutMs?: number } = {},
): { ready: Promise<void>; code: Promise<string>; close: () => void } {
  const port = opts.port ?? CALLBACK_PORT;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const code = new Promise<string>((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    if (url.searchParams.get('state') !== expectedState) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('Invalid login state'));
      return;
    }
    if (error) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('Login failed'));
      rejectCode(new AuthError(`Login was refused: ${error}`));
      return;
    }
    const authCode = url.searchParams.get('code');
    if (!authCode) {
      res.writeHead(400, { 'content-type': 'text/html' }).end(PAGE('No code returned'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE('Signed in to KittenNote'));
    resolveCode(authCode);
  });
  const timer = setTimeout(
    () => rejectCode(new AuthError('Timed out waiting for the browser login')),
    opts.timeoutMs ?? 300_000,
  );
  const close = (): void => {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections?.();
  };
  const ready = new Promise<void>((res, rej) => {
    server.once('error', (err) => {
      rejectCode(err);
      rej(err);
    });
    server.listen(port, '127.0.0.1', () => res());
  });
  code.then(close, close);
  code.catch(() => undefined);
  return { ready, code, close };
}

export function openBrowser(url: string): void {
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  execFile(opener, [url], () => undefined);
}

export interface LoginDeps extends ConfigDeps {
  keychain?: Keychain;
  fetch?: typeof fetch;
  open?: (url: string) => void;
  log?: (line: string) => void;
  port?: number;
  timeoutMs?: number;
}

export async function login(env: Env, deps: LoginDeps = {}): Promise<void> {
  const log = deps.log ?? console.log;
  let config: EnvConfig;
  try {
    config = await resolveConfig(env, { ...deps, refresh: true });
  } catch (err) {
    const cached = await readCachedConfig(env, deps);
    if (!cached) throw err;
    log(
      `Could not read SSM (${err instanceof Error ? err.message : String(err)}); using cached config.`,
    );
    config = cached;
  }
  const { verifier, challenge } = generatePkce();
  const state = b64url(randomBytes(16));
  const callback = waitForCallback(state, { port: deps.port, timeoutMs: deps.timeoutMs });
  await callback.ready;
  const url = buildAuthorizeUrl(config, challenge, state);
  log(`Opening the browser to sign in to KittenNote ${env}. If it does not open, visit:\n${url}`);
  (deps.open ?? openBrowser)(url);
  let code: string;
  try {
    code = await callback.code;
  } finally {
    callback.close();
  }
  const tokens = await exchangeCode(config, code, verifier, deps.fetch ?? fetch);
  await (deps.keychain ?? macKeychain).set(env, tokens.refreshToken as string);
  log(`Signed in. Refresh token stored in the keychain (kittennote / ${env}-refresh-token).`);
}
