/**
 * The shared refresh must really cover both subscription routes.
 *
 * The schedule and the header button live in the opencode-go half, but the
 * Command Code pass is a second service. A wiring bug between them would show
 * up as "the Command Code page never updates" while every unit of each half
 * still passes — so this drives the real `apply()` and asserts, end to end:
 * one `refresh(force)` probes both relays, writes both catalogs, keeps the
 * other providers, and reports the Command Code snapshot through `status()`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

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

/** One relay stub for both hosts: each route has one usable and one dead id. */
function relayFetch(calls) {
  return async (url, init) => {
    const target = String(url)
    calls.push({ url: target, body: init && init.body ? JSON.parse(init.body) : null })
    if (target === 'https://opencode.ai/zen/go/v1/models') {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'og-ok', name: 'OG OK' }, { id: 'og-dead', name: 'OG Dead' }] }) }
    }
    if (target === 'https://api.commandcode.ai/provider/v1/models') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'cc/ok', name: 'CC OK', context_length: 1000000 },
            { id: 'cc/dead', name: 'CC Dead', context_length: 200000 },
          ],
        }),
      }
    }
    if (target.endsWith('/chat/completions')) {
      const model = JSON.parse(init.body).model
      if (model === 'og-ok' || model === 'cc/ok') {
        return { ok: true, status: 200, text: async () => '{}' }
      }
      return {
        ok: false,
        status: model === 'og-dead' ? 404 : 403,
        text: async () => JSON.stringify({ error: { message: 'not available' } }),
      }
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
  const dir = mkdtempSync(join(tmpdir(), 'og-both-'))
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

test('one refresh probes and writes both subscription routes', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/zen/go/v1', models: [] },
      commandcode: { apiKeyEnv: 'COMMANDCODE_API_KEY', api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1', models: [] },
      nvidia: { apiKeyEnv: 'NVIDIA_API_KEY', models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      assert.ok(service, 'the opencode-go service is mounted')

      service.refresh(true)
      await waitIdle(service)
      // The manual button owns its route alone now; the CC pass goes through
      // the CC page's own button.
      service.ccRun(true)
      await waitIdle(service)

      const status = service.status()
      assert.equal(status.version, pkg.version, 'the settings card can show the shipped version')
      assert.equal(status.lastResult && status.lastResult.ok, true, 'the opencode-go pass completed')
      assert.ok(status.commandcode, 'status carries the Command Code snapshot')
      assert.equal(status.commandcode.lastRun.ok, true, 'the Command Code pass completed')

      // Both catalogs were written, and only the 2xx ids survived.
      assert.deepEqual(routes['opencode-go'].models.map((m) => m.id), ['og-ok'])
      assert.deepEqual(routes.commandcode.models.map((m) => m.id), ['cc/ok'])
      assert.equal(routes.commandcode.models[0].contextWindow, 1000000, 'the advertised context_length is written')
      // A third provider is not collateral damage.
      assert.deepEqual(routes.nvidia.models, [])

      // Both relays were actually asked for their model list, and each dead id
      // got a chat-completions probe (not just a listing).
      const urls = calls.map((c) => c.url)
      assert.ok(urls.includes('https://opencode.ai/zen/go/v1/models'))
      assert.ok(urls.includes('https://api.commandcode.ai/provider/v1/models'))
      assert.ok(calls.some((c) => c.body && c.body.model === 'cc/dead'))
      assert.ok(status.logs.some((line) => line.message.includes('[Command Code]')))

      assert.equal(status.commandcode.counts.ok, 1)
      assert.equal(status.commandcode.counts.dead, 1)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('catalog writes escape an ambient HMR transaction', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/zen/go/v1', models: [] },
      commandcode: { apiKeyEnv: 'COMMANDCODE_API_KEY', api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1', models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    // A timer armed inside an HMR transaction carries the transaction's store
    // on every later tick; the host then rejects the catalog write with
    // "HMR transactions cannot be nested". The escape hatch is
    // `hmr.executing.exit` — every edit must run through it.
    const escapes = []
    ctx.get = (name) => (name === 'hmr'
      ? { executing: { exit: (fn) => { escapes.push(1); return fn() } } }
      : undefined)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      service.refresh(true)
      await waitIdle(service)
      service.ccRun(true)
      await waitIdle(service)

      assert.equal(service.status().lastResult.ok, true, 'the opencode-go pass completed')
      assert.equal(service.status().commandcode.lastRun.ok, true, 'the Command Code pass completed')
      assert.deepEqual(routes['opencode-go'].models.map((m) => m.id), ['og-ok'])
      assert.deepEqual(routes.commandcode.models.map((m) => m.id), ['cc/ok'])
      assert.ok(escapes.length >= 2, `both route writes escaped (got ${escapes.length})`)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('an unchanged second refresh reuses the Command Code cache instead of re-probing it', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', api: 'openai-completions', baseURL: 'https://opencode.ai/zen/go/v1', models: [] },
      commandcode: { apiKeyEnv: 'COMMANDCODE_API_KEY', api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1', models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      service.refresh(true)
      await waitIdle(service)
      service.ccRun(true)
      await waitIdle(service)

      calls.length = 0
      service.refresh(false)
      await waitIdle(service)

      const ccProbes = calls.filter((c) => c.url.startsWith('https://api.commandcode.ai') && c.body)
      assert.equal(ccProbes.length, 0, 'no Command Code model was probed again')
      assert.equal(service.status().commandcode.counts.ok, 1)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
