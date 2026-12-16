const codes = {
  tw: 'cn-taiwan-2', sg: 'sgp-singapore-1', de: 'ger-frankfurt-1',
  us: 'us-siliconvalley-2', br: 'br-saopaulo-1',
}

export function regions() {
  return Object.fromEntries(Object.entries(codes).map(([suffix, code]) => [code, {
    accountName: `xmclcampprod${suffix}`, container: 'camp-prod',
  }]))
}

function requireValid(ok) {
  if (!ok) throw new Error('Invalid production Blob configuration')
}

function exactMap(value) {
  requireValid(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 5 && Object.values(codes).every(code => Object.hasOwn(value, code)))
}

// Administrator-only in-memory adapter. No argv, environment, file or logging access.
export function validate(config, keys) {
  exactMap(config)
  exactMap(keys)
  const seen = new Set()
  for (const [code, expected] of Object.entries(regions())) {
    const item = config[code]
    requireValid(item?.accountName === expected.accountName && item.container === expected.container &&
      (item.endpoint === undefined || item.endpoint === `https://${expected.accountName}.blob.core.windows.net`))
    const key = keys[code]
    requireValid(typeof key === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(key) &&
      Buffer.from(key, 'base64').toString('base64') === key && !seen.has(key))
    seen.add(key)
  }
}

export function generateKeys(bySuffix) {
  const keys = Object.fromEntries(Object.entries(codes).map(([suffix, code]) => [code, bySuffix?.[suffix]]))
  validate(regions(), keys)
  return JSON.stringify(keys)
}
