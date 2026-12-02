/**
 * Community Edition CORS defaults. Self-hosted servers use same-origin and
 * explicit CORS_ORIGINS configuration instead of official hosted origins.
 */
export type CorsOrigin = string | RegExp;

export function hostedCorsOrigins(_env?: NodeJS.ProcessEnv): CorsOrigin[] {
  return [];
}
