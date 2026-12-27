import { headers } from 'next/headers'

export type AuthHeadersInput =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>

export interface AuthEnv {
  NODE_ENV?: string
  ALLOWED_GROUPS?: string
  ALLOW_LAN_UNAUTHENTICATED?: string
}

export interface HouseholdAuthResult {
  authorized: boolean
  remoteUser: string | null
  groups: string[]
  reason:
    | 'authenticated'
    | 'lan-fallback'
    | 'dev-mode'
    | 'missing-user'
    | 'missing-group'
    | 'forbidden-group'
    | 'cloudflare-unauthenticated'
  error?: string
}

const DEFAULT_ALLOWED_GROUPS = 'family,admins'

let warnedLanFallbackInProd = false

function readHeader(hdrs: AuthHeadersInput, name: string): string | null {
  if (typeof (hdrs as { get?: unknown }).get === 'function') {
    return (hdrs as { get(name: string): string | null }).get(name)
  }

  const target = name.toLowerCase()
  const record = hdrs as Record<string, string | string[] | undefined>
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) {
        return value.join(', ')
      }
      return value ?? null
    }
  }
  return null
}

/**
 * Parses a comma-separated group allowlist into normalized lowercase group names.
 * Falls back to `['family', 'admins']` when unset or blank.
 */
export function parseAllowedGroups(raw?: string): string[] {
  const source = raw && raw.trim().length > 0 ? raw : DEFAULT_ALLOWED_GROUPS
  return source
    .split(',')
    .map((group) => group.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * Evaluates household access using Authelia ForwardAuth headers (`Remote-User` and
 * `Remote-Groups`) with fail-closed defaults and LAN-only unauthenticated fallback.
 */
export function evaluateHouseholdAuth(
  hdrs: AuthHeadersInput,
  env: AuthEnv = process.env
): HouseholdAuthResult {
  const remoteUser = readHeader(hdrs, 'remote-user')?.trim() || ''
  const remoteGroupsRaw = readHeader(hdrs, 'remote-groups') || ''
  const userGroups = remoteGroupsRaw
    .split(',')
    .map((group) => group.trim().toLowerCase())
    .filter(Boolean)
  const allowedGroups = parseAllowedGroups(env.ALLOWED_GROUPS)

  if (remoteUser) {
    if (userGroups.length === 0) {
      return {
        authorized: false,
        remoteUser,
        groups: [],
        reason: 'missing-group',
        error: 'Access denied: missing household group membership.',
      }
    }

    const hasAllowedGroup = userGroups.some((group) => allowedGroups.includes(group))
    if (!hasAllowedGroup) {
      return {
        authorized: false,
        remoteUser,
        groups: userGroups,
        reason: 'forbidden-group',
        error: 'Access denied: your account is not in an authorized household group.',
      }
    }

    return {
      authorized: true,
      remoteUser,
      groups: userGroups,
      reason: 'authenticated',
    }
  }

  const hasCfRay = Boolean(readHeader(hdrs, 'cf-ray')?.trim())
  const hasCfConnectingIp = Boolean(readHeader(hdrs, 'cf-connecting-ip')?.trim())
  if (hasCfRay || hasCfConnectingIp) {
    return {
      authorized: false,
      remoteUser: null,
      groups: userGroups,
      reason: 'cloudflare-unauthenticated',
      error: 'Authentication required: external requests must be authenticated via Authelia.',
    }
  }

  if (env.ALLOW_LAN_UNAUTHENTICATED === 'true') {
    return {
      authorized: true,
      remoteUser: 'lan-household',
      groups: [],
      reason: 'lan-fallback',
    }
  }

  if (env.NODE_ENV === 'development') {
    return {
      authorized: true,
      remoteUser: 'local-dev',
      groups: [],
      reason: 'dev-mode',
    }
  }

  return {
    authorized: false,
    remoteUser: null,
    groups: userGroups,
    reason: 'missing-user',
    error: 'Unauthorized: missing authenticated household user header.',
  }
}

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
