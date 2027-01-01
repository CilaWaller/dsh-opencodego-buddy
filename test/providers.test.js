import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PROVIDER_IDS,
  PROVIDERS,
  detectProviders,
  identifyProvider,
} from '../providers.js'

test('providers: six known ids split into plan and free classes', () => {
  assert.deepEqual(PROVIDERS.map((p) => p.id), ['oc', 'cc', 'od', 'nv', 'amd', 'sn'])
  assert.deepEqual(PROVIDERS.filter((p) => p.kind === 'plan').map((p) => p.id), ['oc', 'cc', 'od'])
  assert.deepEqual(PROVIDERS.filter((p) => p.kind === 'free').map((p) => p.id), ['nv', 'amd', 'sn'])
  assert.deepEqual(PROVIDER_IDS, ['oc', 'cc', 'od', 'nv', 'amd', 'sn'])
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

test('providers: every provider is active at once (no 1-3 selection)', async () => {
  const source = (await import('node:fs')).readFileSync(new URL('../providers.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /MAX_SELECTION|DEFAULT_SELECTION|sanitizeSelection/)
})
