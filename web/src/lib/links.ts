import { isSafeUrl } from '@kittennote/core';

/**
 * Turns whatever the user typed into a safe href, or null. Bare domains get https://;
 * javascript:, data: and other schemes the doc model forbids are refused.
 */
export function normaliseHref(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('#');
  const candidate = hasScheme ? value : `https://${value}`;
  return isSafeUrl(candidate) ? candidate : null;
}
