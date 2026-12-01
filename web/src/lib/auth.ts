import type { AuthContextProps } from 'react-oidc-context';
import Config from '@/config/config';

/**
 * OIDC config for the shared Cognito user pool, passed to <AuthProvider>.
 * Authorisation code flow; oidc-client-ts adds PKCE automatically. The scopes must be a
 * subset of those allowed on the `kittennote-web-{env}` app client.
 */
export const oidcConfig = {
  authority: Config.authority,
  client_id: Config.userPoolClientId,
  redirect_uri: Config.redirectUri,
  post_logout_redirect_uri: Config.logoutUri,
  response_type: 'code',
  scope: 'openid email profile',
  // Strip the ?code=…&state=… query the IdP appends, leaving a clean URL.
  onSigninCallback: () => {
    window.history.replaceState({}, document.title, '/');
  },
};

/** URL of Cognito's hosted logout endpoint, which clears the IdP session. */
export function logoutUrl(): string {
  return (
    `https://${Config.cognitoDomain}/logout` +
    `?client_id=${encodeURIComponent(Config.userPoolClientId)}` +
    `&logout_uri=${encodeURIComponent(Config.logoutUri)}`
  );
}

/** Clear the local session, then redirect to Cognito's hosted logout so the IdP session ends too. */
export function signOut(auth: AuthContextProps) {
  void auth.removeUser();
  window.location.href = logoutUrl();
}
