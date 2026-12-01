export type DeployEnv = 'sandbox' | 'prod';

/** Hosted zone ids shared across all nakomis projects. */
export const HOSTED_ZONES = {
  sandbox: { hostedZoneId: 'Z03586633NXU18LFL0JTL', zoneName: 'sandbox.nakomis.com' },
  prod: { hostedZoneId: 'Z019437529YGFB53BDUGR', zoneName: 'nakomis.com' },
} as const;

/** The web app's domain: kittennote.{zoneName}. */
export function webDomain(deployEnv: DeployEnv): string {
  return `kittennote.${HOSTED_ZONES[deployEnv].zoneName}`;
}

/** The API's domain: api.kittennote.{zoneName}. */
export function apiDomain(deployEnv: DeployEnv): string {
  return `api.${webDomain(deployEnv)}`;
}

/**
 * Browser origins allowed to call the API and the attachments bucket. The Vite dev server on
 * localhost:3000 is allowed on sandbox only — never on prod.
 */
export function webOrigins(deployEnv: DeployEnv): string[] {
  const origins = [`https://${webDomain(deployEnv)}`];
  if (deployEnv === 'sandbox') origins.push('http://localhost:3000');
  return origins;
}
