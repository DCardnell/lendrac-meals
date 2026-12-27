import { headers } from 'next/headers'
import { evaluateHouseholdAuth, type HouseholdAuthResult } from './auth-core'

export {
  parseAllowedGroups,
  evaluateHouseholdAuth,
  type AuthHeadersInput,
  type AuthEnv,
  type HouseholdAuthResult,
} from './auth-core'

let warnedLanFallbackInProd = false

/**
 * Evaluates household auth for the current Next.js Server Component or Server Action request.
 */
export function requireHouseholdAuth(): HouseholdAuthResult {
  const reqHeaders = headers()
  const result = evaluateHouseholdAuth(reqHeaders, process.env)

  if (
    result.authorized &&
    result.reason === 'lan-fallback' &&
    process.env.NODE_ENV === 'production' &&
    !warnedLanFallbackInProd
  ) {
    warnedLanFallbackInProd = true
    console.warn(
      '[lendrac-meals] WARNING: ALLOW_LAN_UNAUTHENTICATED=true is enabled in production; unauthenticated LAN requests without Cloudflare headers are permitted.'
    )
  }

  return result
}
