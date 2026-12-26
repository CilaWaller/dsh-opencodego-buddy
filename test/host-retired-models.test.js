/**
 * Retired-model hygiene and upstream name propagation.
 *
 * Two display defects the panel used to ship, asserted end to end:
 *  1. A model the provider removed from /models kept its last green `ok`
 *     verdict forever (state entries were never pruned), so the list showed
 *     a dead model as usable after every refresh.
 *  2. A kept config entry froze its display `name`, so an upstream version
 *     bump inside the name (e.g. "… 1017" → "… 1214") never reached the
 *     route config.
 * Plus the selection guard: a manual catalog apply must not resurrect a
 * retired id from a stale `ok` verdict.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { markRetired } from '../catalog.js'

test('markRetired turns non-advertised ids into excluded and keeps advertised ones', () => {
  const states = {
    'a': { kind: 'ok', status: 200, note: '', ms: 10, at: 1 },
    'b': { kind: 'ok', status: 200, note: '', ms: 20, at: 2 },
  }
  const { states: out, retired } = markRetired(states, ['a'], 999)
  assert.deepEqual(retired, ['b'])
  assert.equal(out.a.kind, 'ok')
  assert.equal(out.a.at, 1, 'advertised entries keep their verdict and timestamp')
  assert.equal(out.b.kind, 'excluded')
  assert.equal(out.b.note, '已不在订阅列表')
  assert.equal(out.b.at, 999)
  assert.equal(states.b.kind, 'ok', 'the input map is not mutated')
})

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

/** One opencode-go relay stub whose advertised list can change between runs. */
function ogRelay(state) {
  return async (url, init) => {
    const target = String(url)
    state.calls.push({ url: target, body: init && init.body ? JSON.parse(init.body) : null })
    if (target === 'https://opencode.ai/zen/go/v1/models') {
      return { ok: true, status: 200, json: async () => ({ data: state.models }) }
    }
    if (target.endsWith('/chat/completions')) {
      const model = JSON.parse(init.body).model
      if (state.probedOk.has(model)) return { ok: true, status: 200, text: async () => '{}' }
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'not available' } }) }
    }
    throw new Error(`unexpected url ${target}`)
  }
}

async function waitIdle(service, capMs = 10_000) {
  const deadline = Date.now() + capMs
  while (service.status().running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function inScratchDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'og-retired-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    nv: process.env.NVIDIA_BUDDY_STATE,
    cc: process.env.COMMANDCODE_BUDDY_STATE,
    dsh: process.env.DSH_INSTALL_DIR,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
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

/** Mount the plugin and run refresh #1 (both models advertised, both ok). */
async function mountWithFirstRefresh(routes, state) {
  const services = {}
  const { ctx } = fakeCtx(services, routes)
  const { apply } = await import('../index.js')
  await apply(ctx)
  const service = services.ogRefreshPanel
  service.refresh(true)
  await waitIdle(service)
  assert.equal(service.status().lastResult.ok, true, 'the first refresh completed')
  return service
}

test('a retired model loses its green verdict and the upstream name bump propagates', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const state = {
      calls: [],
      models: [{ id: 'og-ok', name: 'OG OK 1017' }, { id: 'og-gone', name: 'OG Gone' }],
      probedOk: new Set(['og-ok', 'og-gone']),
    }
    globalThis.fetch = ogRelay(state)
    const routes = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/zen/go/v1', models: [] },
    }
    try {
      const service = await mountWithFirstRefresh(routes, state)
      assert.deepEqual(
        routes['opencode-go'].models.map((m) => m.id).sort(),
        ['og-gone', 'og-ok'],
        'both live models were written by the first refresh',
      )

      // The provider retires og-gone and bumps the display name of og-ok.
      state.models = [{ id: 'og-ok', name: 'OG OK 1214' }]
      service.refresh(true)
      await waitIdle(service)
      const status = service.status()
      assert.equal(status.lastResult.ok, true, 'the second refresh completed')

      // The kept entry's name follows the latest /models record instead of
      // freezing at the first write.
      const entry = routes['opencode-go'].models.find((m) => m.id === 'og-ok')
      assert.equal(entry.name, 'OG OK 1214', 'the upstream name bump propagates to the route config')
      assert.deepEqual(routes['opencode-go'].models.map((m) => m.id), ['og-ok'], 'the retired model left the config')

      // The retired id is marked excluded with a reason, not left ok forever.
      const gone = status.models.find((m) => m.id === 'og-gone')
      assert.ok(gone, 'the retired model still appears in the list (with a reason)')
      assert.equal(gone.kind, 'excluded')
      assert.equal(gone.note, '已不在订阅列表')
      assert.equal(gone.inConfig, false)
      assert.ok(status.counts.excluded >= 1, 'the counts include the retired model')
      assert.ok(
        status.logs.some((line) => line.message.includes('已不在订阅列表')),
        'the log names the retired ids',
      )
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('applyCatalog refuses to resurrect a retired id', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const state = {
      calls: [],
      models: [{ id: 'og-ok', name: 'OG OK 1017' }, { id: 'og-gone', name: 'OG Gone' }],
      probedOk: new Set(['og-ok', 'og-gone']),
    }
    globalThis.fetch = ogRelay(state)
    const routes = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/zen/go/v1', models: [] },
    }
    try {
      const service = await mountWithFirstRefresh(routes, state)

      // Retire og-gone, then request a catalog apply that still includes it
      // (the selection UI lists known ids, so this can legitimately happen).
      state.models = [{ id: 'og-ok', name: 'OG OK 1214' }]
      service.refresh(true)
      await waitIdle(service)

      const result = await service.applyCatalog('og', ['og-ok', 'og-gone'])
      assert.equal(result.ok, true)
      assert.equal(result.count, 1, 'only the still-advertised model was written')
      assert.deepEqual(routes['opencode-go'].models.map((m) => m.id), ['og-ok'], 'the retired id did not come back')
      assert.ok(
        service.status().logs.some((line) => line.message.includes('已忽略不在当前订阅列表中的选择')),
        'the ignored stale selection is logged',
      )
    } finally {
      globalThis.fetch = realFetch
    }
  })
})