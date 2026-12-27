import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseAllowedGroups, evaluateHouseholdAuth } from './auth-core'

describe('parseAllowedGroups', () => {
  it('defaults to family and admins when unset or blank', () => {
    assert.deepEqual(parseAllowedGroups(undefined), ['family', 'admins'])
    assert.deepEqual(parseAllowedGroups('   '), ['family', 'admins'])
  })

  it('parses comma-separated groups trimmed and lowercased', () => {
    assert.deepEqual(parseAllowedGroups(' Family , ADMINS , household '), [
      'family',
      'admins',
      'household',
    ])
  })
})

describe('evaluateHouseholdAuth', () => {
  it('allows valid Remote-User with family or admins group (case-insensitive)', () => {
    const familyRes = evaluateHouseholdAuth(
      new Headers({
        'remote-user': 'dan',
        'remote-groups': 'users, Family, editors',
      }),
      { NODE_ENV: 'production' }
    )
    assert.equal(familyRes.authorized, true)
    assert.equal(familyRes.remoteUser, 'dan')
    assert.equal(familyRes.reason, 'authenticated')

    const adminsRes = evaluateHouseholdAuth(
      new Headers({
        'Remote-User': 'sarah',
        'Remote-Groups': 'ADMINS',
      }),
      { NODE_ENV: 'production' }
    )
    assert.equal(adminsRes.authorized, true)
    assert.equal(adminsRes.remoteUser, 'sarah')
    assert.equal(adminsRes.reason, 'authenticated')
  })

  it('rejects authenticated users in the wrong group even when LAN fallback is enabled', () => {
    const wrongGroup = evaluateHouseholdAuth(
      new Headers({
        'remote-user': 'visitor',
        'remote-groups': 'guests, viewers',
      }),
      { NODE_ENV: 'production', ALLOW_LAN_UNAUTHENTICATED: 'true' }
    )
    assert.equal(wrongGroup.authorized, false)
    assert.equal(wrongGroup.reason, 'forbidden-group')

    const missingGroup = evaluateHouseholdAuth(
      new Headers({
        'remote-user': 'visitor',
      }),
      { NODE_ENV: 'production', ALLOW_LAN_UNAUTHENTICATED: 'true' }
    )
    assert.equal(missingGroup.authorized, false)
    assert.equal(missingGroup.reason, 'missing-group')
  })

  it('rejects missing Remote-User by default in production and test environments', () => {
    const prodRes = evaluateHouseholdAuth(new Headers(), { NODE_ENV: 'production' })
    assert.equal(prodRes.authorized, false)
    assert.equal(prodRes.reason, 'missing-user')

    const emptyEnvRes = evaluateHouseholdAuth(new Headers(), {})
    assert.equal(emptyEnvRes.authorized, false)
    assert.equal(emptyEnvRes.reason, 'missing-user')
  })

  it('allows ALLOW_LAN_UNAUTHENTICATED on LAN but blocks when Cloudflare headers are present', () => {
    const lanRes = evaluateHouseholdAuth(new Headers(), {
      NODE_ENV: 'production',
      ALLOW_LAN_UNAUTHENTICATED: 'true',
    })
    assert.equal(lanRes.authorized, true)
    assert.equal(lanRes.reason, 'lan-fallback')

    const cfRayRes = evaluateHouseholdAuth(
      new Headers({
        'cf-ray': '8a1b2c3d4e5f-LHR',
      }),
      {
        NODE_ENV: 'production',
        ALLOW_LAN_UNAUTHENTICATED: 'true',
      }
    )
    assert.equal(cfRayRes.authorized, false)
    assert.equal(cfRayRes.reason, 'cloudflare-unauthenticated')

    const cfIpRes = evaluateHouseholdAuth(
      new Headers({
        'cf-connecting-ip': '203.0.113.10',
      }),
      {
        NODE_ENV: 'production',
        ALLOW_LAN_UNAUTHENTICATED: 'true',
      }
    )
    assert.equal(cfIpRes.authorized, false)
    assert.equal(cfIpRes.reason, 'cloudflare-unauthenticated')
  })
})
