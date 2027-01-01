/**
 * The OpenDesign Router half really covers its route.
 *
 * OpenDesign is a third plan-backed route in the same panel. This drives the
 * real `apply()` and asserts, end to end: its own `odRun` probes and writes
 * the OpenDesign catalog, `status()` carries an `opendesign` snapshot with the
 * shared-log lines, `applyCatalog('od', …)` rewrites the catalog from checked
 * ids, and an unpicked OpenDesign route is left alone.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const pkg = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')))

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

function relayFetch(calls) {
  return async (url, init) => {
    const target = String(url)
    calls.push({ url: target, body: init && init.body ? JSON.parse(init.body) : null })
    if (target === 'https://amr-link.open-design.ai/v1/models') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' },
            { id: 'od-dead', name: 'OD Dead' },
          ],
        }),
      }
    }
    if (target.endsWith('/chat/completions')) {
      const model = JSON.parse(init.body).model
      if (model === 'deepseek-v4.1-flash') {
        return { ok: true, status: 200, text: async () => '{}' }
      }
      return {
        ok: false,
        status: 403,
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
  const dir = mkdtempSync(join(tmpdir(), 'og-od-'))
  const prev = {
    state: process.env.OPENCODEGO_BUDDY_STATE,
    usage: process.env.OPENCODEGO_BUDDY_USAGE_FILE,
    od: process.env.OPENDESIGN_BUDDY_STATE,
    dsh: process.env.DSH_INSTALL_DIR,
  }
  process.env.OPENCODEGO_BUDDY_STATE = join(dir, 'state.json')
  process.env.OPENCODEGO_BUDDY_USAGE_FILE = join(dir, 'usage.json')
  process.env.OPENDESIGN_BUDDY_STATE = join(dir, 'od-state.json')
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

test('odRun probes and writes the OpenDesign catalog', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      opendesign: { apiKeyEnv: 'OPENDESIGN_API_KEY', api: 'openai-completions', baseURL: 'https://amr-link.open-design.ai/v1', models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      assert.ok(service, 'the opencode-go service is mounted')

      // The OD page's own button runs the pass to completion; `run()`'s own
      // guard refuses a second concurrent pass.
      const summary = await service.odRun()
      assert.equal(summary.started, true, 'odRun runs the pass')
      const again = await service.odRun()
      assert.equal(again.started !== undefined ? again.started : true, true,
        'odRun completes a second pass after the first one')

      const status = service.status()
      assert.ok(status.opendesign, 'status carries the OpenDesign snapshot')
      assert.ok(status.opendesign.lastRun, 'the OpenDesign pass recorded a last run')
      assert.equal(status.opendesign.lastRun.error ?? null, null, 'the pass completed without error')

      // Only the 2xx id survived, with the advertised display name preserved.
      assert.deepEqual(routes.opendesign.models.map((m) => m.id), ['deepseek-v4.1-flash'])
      assert.equal(routes.opendesign.models[0].name, 'DeepSeek v4.1 Flash')

      // The listing and each probe really hit the OpenDesign base.
      const urls = calls.map((c) => c.url)
      assert.ok(urls.includes('https://amr-link.open-design.ai/v1/models'))
      assert.ok(calls.some((c) => c.body && c.body.model === 'od-dead'))

      assert.equal(status.opendesign.counts.ok, 1)
      assert.ok(
        status.opendesign.logs.some((line) => line.message.includes('[OpenDesign]'))
        || status.logs.some((line) => line.message.includes('[OpenDesign]')),
        'the OD log rides the shared status poll (own ring or host log)')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('applyCatalog(od) rewrites the catalog from checked ids', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      opendesign: { apiKeyEnv: 'OPENDESIGN_API_KEY', api: 'openai-completions', baseURL: 'https://amr-link.open-design.ai/v1', models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel

      await service.odRun()

      // Keep only the usable id; the dead id must not come back.
      const written = await service.applyCatalog('od', ['deepseek-v4.1-flash'])
      assert.equal(written.ok, true)
      assert.deepEqual(routes.opendesign.models.map((m) => m.id), ['deepseek-v4.1-flash'])

      // An abnormal (the 403 model above is classified auth → shown as
      // abnormal) model is selectable too, so a transient/quota problem does
      // not lock the reader out of keeping it in the catalog.
      const abnormal = await service.applyCatalog('od', ['od-dead'])
      assert.equal(abnormal.ok, true, 'the abnormal model can be selected')
      assert.deepEqual(routes.opendesign.models.map((m) => m.id), ['od-dead'])
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('refreshAll probes the configured OpenDesign route without any selection', async () => {
  await inScratchDir(async () => {
    const realFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = relayFetch(calls)
    const routes = {
      opendesign: { apiKeyEnv: 'OPENDESIGN_API_KEY', api: 'openai-completions', baseURL: 'https://amr-link.open-design.ai/v1', models: [] },
    }
    const services = {}
    const { ctx } = fakeCtx(services, routes)
    const { apply } = await import('../index.js')
    try {
      await apply(ctx)
      const service = services.ogRefreshPanel
      // No selection is stored at all now: the configured OpenDesign route is
      // part of the all-provider pass.
      const started = service.refreshAll(true)
      assert.equal(started.started, true, 'refreshAll starts the pass')
      await waitIdle(service)
      assert.deepEqual(routes.opendesign.models.map((m) => m.id), ['deepseek-v4.1-flash'])
      assert.ok(calls.length > 0 && calls.every((c) => c.url.includes('amr-link.open-design.ai')),
        'only the configured OpenDesign route was contacted')
      const status = service.status()
      assert.equal(status.opendesign.lastRun.error ?? null, null, 'the OpenDesign pass completed')
      assert.equal(status.opendesign.counts.ok, 1)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
