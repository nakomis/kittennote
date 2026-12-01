import configJson from './config.json';

export interface KittenNoteConfig {
  env: string;
  region: string;
  authority: string;
  userPoolId: string;
  userPoolClientId: string;
  cognitoDomain: string;
  redirectUri: string;
  logoutUri: string;
  apiUrl: string;
}

/**
 * Runtime configuration, baked in at build time.
 *
 * `config.json` is untracked: `scripts/set-config.sh <env>` writes it from SSM before a real
 * build, and local/CI test runs seed it from the committed `config.json.template`.
 */
const Config = configJson as KittenNoteConfig;

export default Config;
