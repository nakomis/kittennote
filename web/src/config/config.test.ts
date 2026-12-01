import { describe, expect, it } from 'vitest';
import Config from './config';
import template from './config.json.template?raw';

describe('Config', () => {
  it('exposes every key the app reads', () => {
    for (const key of [
      'env',
      'region',
      'authority',
      'userPoolId',
      'userPoolClientId',
      'cognitoDomain',
      'redirectUri',
      'logoutUri',
      'apiUrl',
    ] as const) {
      expect(Config[key]).toEqual(expect.any(String));
    }
  });

  it('has the same keys as the committed template set-config.sh fills in', () => {
    expect(Object.keys(Config).sort()).toEqual(Object.keys(JSON.parse(template)).sort());
  });
});
