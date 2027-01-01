/**
 * The all-provider Refresh page and the auto-refresh schedule are no longer
 * gated by a 1-3 provider selection: one pass refreshes every configured
 * provider, including the free-tier routes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function fakeCtx(services, routes) {
  const override = { providers: routes }
  return {
    ctx: {
      configEditor: {
        configuration: () => [{
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
          inherited: {},
          override,
        }],
        async edit(entry, fn) {
          const next = fn(override, {})
          for (const key of Object.keys(next.providers || {})) routes[key] = next.providers[key]
          return next
        },
      },
      credentials: { resolve: async () => ({ value: 'k' }) },
      effect: () => () => {},
      get: () => undefined,
      on: () => () => {},
      provide: (key, value) => { services[key] = value },
      timer: { interval: () => () => {} },
    },
    override,
  }
}

const CATALOGS = [
  ['https://opencode.ai/zen/go/v1', 'og-ok', 'og-dead'],
  ['https://api.commandcode.ai/provider/v1', 'cc/ok', 'cc/dead'],
  ['https://amr-link.open-design.ai/v1', 'od-ok', 'od-dead'],
  ['https://integrate.api.nvidia.com/v1', 'nv-ok', 'nv-dead'],
  ['https://developer.amd.com.cn/radeon/api/v1', 'amd-ok', 'amd-dead'],
  ['https://token.sensenova.cn/v1', 'sn-ok', 'sn-dead'],
]

function baseOf(url) {
  return String(url).replace(/\/(?:models|chat\/completions)$/, '')
}

function relayFetch(calls) {
  const byBase = new Map(CATALOGS.map(([base, okId, deadId]) => [base, { okId, deadId }]))
  return async (url, init) => {
    const target = String(url)
    calls.push({ url: target, body: init && init.body ? JSON.parse(init.body) : null })
    const entry = byBase.get(baseOf(target))
    if (!entry) throw new Error(`unexpected url ${target}`)
    if (target.endsWith('/models')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: entry.okId, name: 'Usable Model' },
            { id: entry.deadId, name: 'Dead Model' },
            { id: `${entry.okId}-slow`, name: 'Slow Model' },
          ],
        }),
      }
    }
    const model = JSON.parse(init.body).model
    if (model === entry.okId) return { ok: true, status: 200, text: async () => '{}' }
    if (model === `${entry.okId}-slow`) {
      return {
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { message: 'rate limited' } }),
      }
    }
    return {
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: { message: 'not available' } }),
    }
  }
}

function waitIdle(service, capMs = 15_000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + capMs
    const poll = () => {
      if (!service.status().running) return resolve()
      if (Date.now() >= deadline) return reject(new Error('refreshAll did not finish'))
      setTimeout(poll, 5)
    }
    poll()
  })
}

async function inScratchDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'og-all-'))
  const keys = [
    'OPENCODEGO_BUDDY_STATE', 'OPENCODEGO_BUDDY_USAGE_FILE', 'OPENDESIGN_BUDDY_STATE',
    'NV_BUDDY_STATE', 'AMD_BUDDY_STATE', 'SN_BUDDY_STATE', 'COMMANDCODE_BUDDY_STATE',
    'DSH_INSTALL_DIR',
  ]
  const prev = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.OPENDESIGN_BUDDY_STATE = join(dir, 'od-state.json')
  // free-probe.js keys its state by provider id: nv → NV_BUDDY_STATE, sn →
  // SN_BUDDY_STATE. Using NVIDIA_BUDDY_STATE / SENSENOVA_BUDDY_STATE here
  // writes the test fixtures into the real ~/.dsh state files.
  process.env.NV_BUDDY_STATE = join(dir, 'nv-state.json')
  process.env.AMD_BUDDY_STATE = join(dir, 'amd-state.json')
  process.env.SN_BUDDY_STATE = join(dir, 'sn-state.json')
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, 'cc-state.json')
  delete process.env.DSH_INSTALL_DIR
  try {
    return await fn(dir)
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

test('refreshAll refreshes every configured provider, free tiers included', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions', baseURL: CATALOGS[0][0], models: [] },
      commandcode: { apiKeyEnv: 'COMMANDCODE_API_KEY', api: 'openai-completions', baseURL: CATALOGS[1][0], models: [] },
      opendesign: { apiKeyEnv: 'OPENDESIGN_API_KEY', api: 'openai-completions', baseURL: CATALOGS[2][0], models: [] },
      nvidia: { apiKeyEnv: 'NVIDIA_API_KEY', api: 'openai-completions', baseURL: CATALOGS[3][0], models: [] },
      amd: { apiKeyEnv: 'AMD_API_KEY', api: 'openai-completions', baseURL: CATALOGS[4][0], models: [] },
      sensenova: { apiKeyEnv: 'SENSENOVA_API_KEY', api: 'openai-completions', baseURL: CATALOGS[5][0], models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      assert.ok(service, 'the host service is mounted')
      assert.equal(typeof service.setSelection, 'undefined', 'the 1-3 selection API is gone')
      const info = service.providers()
      assert.equal(info.detected.length, 6, 'all six providers are detected')
      assert.equal(info.selection, undefined, 'the provider snapshot no longer carries a selection')

      const first = service.refreshAll(true)
      assert.equal(first.started, true, 'refreshAll starts a pass')
      const second = service.refreshAll(true)
      assert.equal(second.started, false, 'a second refreshAll is refused while the pass runs')
      await waitIdle(service)

      // Each configured catalog kept its usable id and dropped the dead one.
      assert.deepEqual(routes['opencode-go'].models.map((m) => m.id), ['og-ok'])
      assert.deepEqual(routes.commandcode.models.map((m) => m.id), ['cc/ok'])
      assert.deepEqual(routes.opendesign.models.map((m) => m.id), ['od-ok'])
      assert.deepEqual(routes.nvidia.models.map((m) => m.id), ['nv-ok'])
      assert.deepEqual(routes.amd.models.map((m) => m.id), ['amd-ok'])
      assert.deepEqual(routes.sensenova.models.map((m) => m.id), ['sn-ok'])

      const urls = calls.map((c) => c.url)
      for (const [base] of CATALOGS) {
        assert.ok(urls.includes(`${base}/models`), `the listing for ${base} was fetched`)
      }
      for (const [, , deadId] of CATALOGS) {
        assert.ok(calls.some((c) => c.body && c.body.model === deadId), `${deadId} was probed`)
      }
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('a saved abnormal (slow) free-tier model is selectable and survives refresh', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      nvidia: { apiKeyEnv: 'NVIDIA_API_KEY', api: 'openai-completions', baseURL: CATALOGS[3][0], models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      service.refreshAll(true)
      await waitIdle(service)
      assert.deepEqual(routes.nvidia.models.map((m) => m.id), ['nv-ok'],
        'only the healthy unconfigured model is written automatically')
      assert.ok(calls.some((c) => c.body && c.body.model === 'nv-ok-slow'),
        'the 429 model was probed and classified abnormal')

      const saved = await service.applyCatalog('nv', ['nv-ok-slow'])
      assert.equal(saved.ok, true, 'the abnormal free-tier model can be selected')
      assert.deepEqual(routes.nvidia.models.map((m) => m.id), ['nv-ok-slow'])

      service.refreshAll(true)
      await waitIdle(service)
      assert.deepEqual(routes.nvidia.models.map((m) => m.id), ['nv-ok-slow'],
        'the configured abnormal model survives the next refresh')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
