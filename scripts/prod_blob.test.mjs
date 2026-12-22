import test from 'node:test'
import assert from 'node:assert/strict'
import { regions, generateKeys, validate } from './prod_blob.mjs'

const mock = Object.fromEntries(['tw','sg','de','us','br'].map((id,i) => [id, Buffer.alloc(64,i).toString('base64')]))
const keys = JSON.parse(generateKeys(mock))

test('five regions round trip', () => {
  validate(regions(), keys)
  assert.equal(keys['us-siliconvalley-2'], mock.us)
})
test('missing input cannot serialize as empty object', () => {
  for (const sg of [undefined, '', 'bad', mock.tw]) assert.throws(() => generateKeys({...mock, sg}))
  assert.throws(() => generateKeys({}))
})
test('reject incomplete or mismatched maps', () => {
  for (const bad of [{}, null, [], {...keys, extra: mock.tw}]) assert.throws(() => validate(regions(), bad))
  for (const patch of [{container:'camp-staging'}, {accountName:'other'}, {endpoint:'https://example.org'}]) {
    const config = regions()
    Object.assign(config['cn-taiwan-2'], patch)
    assert.throws(() => validate(config, keys))
  }
})

import { readFileSync } from 'node:fs'
import { generateDeployment, validateDeployment } from './prod_blob.mjs'
import { REQUIRED_API_BINDINGS, validateWorkerBindingNames } from './production-worker-config.mjs'

test('production map and simulated serialized secret agree; diagnostics are redacted', () => {
  const pair = generateDeployment(mock)
  const toml = readFileSync(new URL('../apps/api/wrangler.toml', import.meta.url), 'utf8')
  const config = toml.match(/^MOT_V1_AZURE_BLOB_REGIONS_JSON = '([^']+)'/m)[1]
  validateDeployment(config, pair.MOT_V1_AZURE_BLOB_REGION_KEYS_JSON)
  for (const raw of ['', 'secret-marker', '{}', JSON.stringify({...keys, 'sgp-singapore-1': undefined})]) {
    assert.throws(() => validateDeployment(config, raw), e => /^(Missing|Malformed) Blob/.test(e.message) && !e.message.includes('secret-marker') && !e.message.includes(mock.tw))
  }
})

test('production API requires separate regional secret', () => {
  const bindings = REQUIRED_API_BINDINGS.map(name => ({name}))
  validateWorkerBindingNames(bindings, 'api')
  assert.throws(() => validateWorkerBindingNames(bindings, 'production-api'), /MOT_V1_AZURE_BLOB_REGION_KEYS_JSON/)
  validateWorkerBindingNames([...bindings, {name:'MOT_V1_AZURE_BLOB_REGION_KEYS_JSON'}], 'production-api')
})
