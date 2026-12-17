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
