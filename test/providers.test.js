import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SELECTION,
 MAX_SELECTION,
  MIN_SELECTION,
  PROVIDERS,
  detectProviders,
  identifyProvider,
  sanitizeSelection,
} from '../providers.js'

test('providers: six known ids split into plan and free classes', () => {
  assert.deepEqual(PROVIDERS.map((p) => p.id), ['oc', 'cc', 'od', 'nv', 'amd', 'sn'])
  assert.deepEqual(PROVIDERS.filter((p) => p.kind === 'plan').map((p) => p.id), ['oc', 'cc', 'od'])
  assert.deepEqual(PROVIDERS.filter((p) => p.kind === 'free').map((p) => p.id), ['nv', 'amd', 'sn'])
  assert.deepEqual(DEFAULT_SELECTION, ['oc', 'cc', 'nv'])
})

test('providers: identified by baseURL before key name', () => {
  assert.equal(identifyProvider('my-amd', { baseURL: 'https://developer.amd.com.cn/radeon/api/v1/' }), 'amd')
  assert.equal(identifyProvider('my-sn', { baseURL: 'https://token.sensenova.cn/v1' }), 'sn')
  assert.equal(identifyProvider('renamed-nv', { baseURL: 'https://integrate.api.nvidia.com/v1' }), 'nv')
  // Classic keys still work when baseURL is omitted.
  assert.equal(identifyProvider('sensenova', {}), 'sn')
  assert.equal(identifyProvider('unrelated', { baseURL: 'https://example.com/v1' }), null)
})

test('providers: detectProviders reports configured rows and model counts', () => {
  const found = detectProviders({
    'custom-oc': { baseURL: 'https://opencode.ai/zen/go/v1', models: [{ id: 'a' }, { id: 'b' }] },
    amd: { baseURL: 'https://developer.amd.com.cn/radeon/api/v1', apiKeyEnv: 'MY_AMD_KEY' },
    other: { baseURL: 'https://example.com/v1' },
  })
  assert.deepEqual([...found.keys()].sort(), ['amd', 'oc'])
  assert.equal(found.get('oc').key, 'custom-oc')
  assert.equal(found.get('oc').modelCount, 2)
  assert.equal(found.get('amd').apiKeyEnv, 'MY_AMD_KEY')
})

test('providers: selection stays within 1..3 valid unique ids', () => {
  assert.deepEqual(sanitizeSelection(undefined), ['oc', 'cc', 'nv'])
  assert.deepEqual(sanitizeSelection(['amd', 'sn', 'nv']), ['amd', 'sn', 'nv'])
  assert.deepEqual(sanitizeSelection(['amd', 'sn', 'nv', 'oc']), ['amd', 'sn', 'nv'])
  assert.deepEqual(sanitizeSelection(['bogus', 'amd']), ['amd'])
  // Explicit picks are never dropped just because a route is unconfigured.
  assert.deepEqual(sanitizeSelection(['cc'], new Map([['amd', {}], ['sn', {}]])), ['cc'])
  assert.deepEqual(sanitizeSelection(['oc', 'amd', 'sn'], new Map([['amd', {}], ['sn', {}]])), ['oc', 'amd', 'sn'])
  assert.ok(sanitizeSelection([]).length >= MIN_SELECTION)
})
