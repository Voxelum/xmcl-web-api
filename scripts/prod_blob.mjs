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

// Validate the serialized pair in memory before handing it to a secret writer.
export function validateDeployment(configJson, keysJson) {
  const parse = (raw, label) => {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error(`Missing ${label}`)
    try { return JSON.parse(raw) } catch { throw new Error(`Malformed ${label}`) }
  }
  const config = parse(configJson, 'Blob regions')
  const keys = parse(keysJson, 'Blob region keys')
  for (const code of Object.values(codes)) {
    if (!keys?.[code]) throw new Error(`Missing Blob key: ${code}`)
  }
  validate(config, keys)
}

export function generateDeployment(bySuffix) {
  const config = JSON.stringify(regions())
  const keys = generateKeys(bySuffix)
  validateDeployment(config, keys)
  return { MOT_V1_AZURE_BLOB_REGIONS_JSON: config, MOT_V1_AZURE_BLOB_REGION_KEYS_JSON: keys }
}
