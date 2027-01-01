/**
 * Command Code probe half (`commandcode.js`) and the catalog helpers it shares
 * with the opencode-go half (`catalog.js`).
 *
 * The tests below drive the real module through a fake Cordis host instead of
 * re-implementing its rules: the point of the half is the interaction between
 * "what the listing advertises", "what a real Chat Completions probe answers",
 * "what the state cache remembers" and "what gets written back through
 * configEditor". Each case therefore mounts the module, runs one or two
 * passes, and inspects the resulting override.
 *
 * The state path is resolved per call now, but each case still gets a fresh
 * module instance (cache-busting query) and a fresh temp directory, so one
 * case's in-memory cache cannot silently decide another case's probe plan.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CATALOG_TRUST_MS, classifyStatus, planCatalog, toModel } from '../catalog.js'

/** Route key the module owns; kept local so the module can be loaded lazily. */
const CC_ROUTE = 'commandcode'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'
const STATE_NAME = 'commandcode-state.json'

let caseSeq = 0

/**
 * Load a pristine copy of `commandcode.js` with a state file inside `dir`.
 * A query string makes Node evaluate the module again, which gives each case
 * its own in-memory cache. The state path itself is resolved per call now, so
 * the env override must stay in force for the whole case: cases run
 * sequentially and each one re-points it at its own fresh directory, so the
 * last case's leftover value is harmless.
 */
async function loadCommandCode(dir) {
  process.env.COMMANDCODE_BUDDY_STATE = join(dir, STATE_NAME)
  caseSeq += 1
  return import(`../commandcode.js?commandcode-case=${caseSeq}`)
}

/** Run `fn` with a throwaway directory, always cleaned up (state file included). */
async function inScratchDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cc-probe-'))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Minimal Response-alike for the probe path (`probeOnce` only reads `text`). */
function response(status, payload) {
  const text = payload === undefined ? '' : JSON.stringify(payload)
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

/** Minimal Response-alike for `GET /models` (`run` only reads `json`). */
function modelsResponse(data) {
  return { ok: true, status: 200, json: async () => ({ data }) }
}

/**
 * A Cordis context with exactly the surface `mountCommandCode` uses:
 * a config editor whose `edit` result becomes the next override (so tests can
 * inspect what was actually written), and credentials that resolve the
 * Command Code key.
 */
function fakeHost({ route, others = {} } = {}) {
  const state = {
    providers: { ...others },
    override: null,
    writes: [],
    editCalls: 0,
  }
  if (route) state.providers[CC_ROUTE] = route
  state.override = { providers: state.providers }

  const ctx = {
    configEditor: {
      configuration: () => [{
        entry: { options: { id: 'llm-pi-ai', name: PI_AI } },
        inherited: {},
        override: state.override,
      }],
      async edit(entry, fn) {
        state.editCalls += 1
        // `current` is the row's raw config, `inherited` the layer below it.
        // Passing the same empty layer the real host would keeps the merge
        // under test instead of hiding it in the fake.
        const next = fn({ providers: state.providers }, {})
        state.providers = next.providers
        state.override = next
        state.writes.push(next)
        return next
      },
    },
    credentials: {
      resolve: async (name) => (name === 'COMMANDCODE_API_KEY' ? { value: 'test-key' } : undefined),
    },
    // Mount does not use these today, but the real context has them.
    provide() {},
    effect() {},
  }
  return { ctx, state }
}

/**
 * Relay double: `/models` answers the current listing, `/chat/completions`
 * delegates to `probe` and records every attempt. Recording attempts (not
 * models) is what makes the `max_completion_tokens` → `max_tokens` retry
 * visible; `setModels` models a listing that changes between runs.
 */
function fakeRelay({ models = [], probe = () => response(200, { choices: [] }) } = {}) {
  const probed = []
  const urls = []
  let advertises = models
  let verdict = probe
  return {
    probed,
    urls,
    setModels(next) { advertises = next },
    setProbe(next) { verdict = next },
    async fetch(url, init = {}) {
      const target = String(url)
      urls.push(target)
      if (target.endsWith('/models')) return modelsResponse(advertises)
      if (!target.endsWith('/chat/completions')) throw new Error(`unexpected URL ${target}`)
      const body = init.body ? JSON.parse(init.body) : {}
      const tokenParam = body.max_tokens === undefined ? 'max_completion_tokens' : 'max_tokens'
      probed.push({ id: body.model, tokenParam, headers: init.headers })
      return verdict(body.model, body, init)
    },
  }
}

function mountFor(mod, { route, others, relay } = {}) {
  const host = fakeHost({ route, others })
  const mounted = mod.mountCommandCode(host.ctx, { relay, version: '1.15.0', log: () => {} })
  return { ...host, mounted }
}

// ── a forced pass over the whole listing ──────────────────────────────────

test('commandcode: a forced run probes every advertised model and writes only 2xx ids', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = {
      api: 'openai-completions',
      baseURL: 'https://cc.example/v1',
      apiKeyEnv: 'COMMANDCODE_API_KEY',
      displayName: 'Command Code',
      models: [],
    }
    const otherRoute = {
      api: 'openai-completions',
      baseURL: 'https://og.example/v1',
      models: [{ id: 'og/one', name: 'OG One' }],
    }
    const relay = fakeRelay({
      models: [
        { id: 'cc/alpha', name: 'Alpha', context_length: 200000, modalities: { input: ['text', 'image'] } },
        { id: 'cc/beta', name: 'Beta' },
        { id: 'cc/gamma' },
        { id: 'cc/delta' },
      ],
      probe: (id) => {
        if (id === 'cc/alpha' || id === 'cc/gamma') return response(200, { choices: [] })
        if (id === 'cc/beta') return response(403, { error: { message: 'not in this plan' } })
        return response(500, { error: { message: 'upstream exploded' } })
      },
    })
    const { state, mounted } = mountFor(mod, { route, others: { 'opencode-go': otherRoute }, relay })

    const result = await mounted.run({ trigger: 'test', force: true })

    assert.equal(result.started, true)
    assert.equal(result.ok, true)
    assert.equal(result.total, 4)
    assert.equal(result.probed, 4, 'force bypasses the trust window and negative cache')
    assert.equal(result.usable, 2)
    // Concurrency means completion order is not stable, but the set of probed
    // ids must be exactly the advertised one.
    assert.deepEqual(relay.probed.map((p) => p.id).sort(),
      ['cc/alpha', 'cc/beta', 'cc/delta', 'cc/gamma'])

    assert.equal(state.editCalls, 1, 'a changed catalog is written exactly once')
    const written = state.override.providers[CC_ROUTE]
    assert.deepEqual(written.models.map((m) => m.id), ['cc/alpha', 'cc/gamma'],
      'only 2xx probes may be written, in listing order')
    // New entries declare what the relay advertised: name, input modalities
    // and the context window. 403/500 ids must not be onboarded.
    assert.deepEqual(written.models[0], {
      id: 'cc/alpha',
      name: 'Alpha',
      input: ['text', 'image'],
      contextWindow: 200000,
    })

    // The write replaces the whole route row, so every hand-tuned field on it
    // has to survive: endpoint, api kind, credential name and display label.
    assert.equal(written.api, 'openai-completions')
    assert.equal(written.baseURL, 'https://cc.example/v1')
    assert.equal(written.apiKeyEnv, 'COMMANDCODE_API_KEY')
    assert.equal(written.displayName, 'Command Code')
    // Both routes live in the same llm-pi-ai row; touching one must not drop
    // the other's providers.
    assert.deepEqual(state.override.providers['opencode-go'], otherRoute)
  })
})

// ── the required session header ───────────────────────────────────────────

test('commandcode: every probe carries one CommandCode-Session-Id per pass', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] }
    const relay = fakeRelay({
      models: [{ id: 'cc/a' }, { id: 'cc/b' }, { id: 'cc/c' }],
      probe: () => response(200, { choices: [] }),
    })
    const { mounted } = mountFor(mod, { route, relay })

    await mounted.run({ trigger: 'test', force: true })
    const first = relay.probed.map((p) => p.headers?.['CommandCode-Session-Id'])
    assert.equal(first.length, 3)
    assert.ok(first.every((v) => typeof v === 'string' && v.length > 0),
      'every inference request sends a session id (400 session_id_required otherwise)')
    assert.equal(new Set(first).size, 1, 'one value per pass, like one value per conversation')

    await mounted.run({ trigger: 'test', force: true })
    const second = relay.probed.slice(3).map((p) => p.headers?.['CommandCode-Session-Id'])
    assert.equal(second.length, 3)
    assert.equal(new Set(second).size, 1)
    assert.notEqual(second[0], first[0], 'a new pass starts a new conversation id')
  })
})

// ── a transient failure is not evidence the model is gone ─────────────────

test('commandcode: a transiently failing model already in the catalog keeps its fields', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const oldEntry = {
      id: 'cc/old',
      name: 'Old Name',
      contextWindow: 128000,
      maxTokens: 4096,
      input: ['text'],
    }
    // `gone/stale` exists only so the second pass has a real removal to write;
    // without a changed signature `writeCatalog` skips `editor.edit`, and the
    // preservation guarantee would be unobservable through the override.
    const route = {
      api: 'openai-completions',
      baseURL: 'https://cc.example/v1',
      models: [oldEntry, { id: 'gone/stale', name: 'Stale' }],
    }
    const relay = fakeRelay({
      models: [
        { id: 'cc/old', name: 'Advertised Old', context_length: 999999 },
        { id: 'gone/stale', name: 'Stale' },
      ],
      probe: () => response(200, { choices: [] }),
    })
    const { state, mounted } = mountFor(mod, { route, relay })

    // Pass 1 establishes the cache: a model that has served once may be kept
    // through a later hiccup.
    const first = await mounted.run({ force: true })
    assert.equal(first.ok, true)
    assert.equal(first.usable, 2)

    // Pass 2: the old model now returns 500, a brand-new one cannot be
    // reached at all. Neither failure is a model verdict.
    relay.setModels([
      { id: 'cc/old', name: 'Advertised Old', context_length: 999999 },
      { id: 'cc/new', name: 'New' },
    ])
    relay.setProbe((id) => {
      if (id === 'cc/old') return response(500, { error: { message: 'upstream exploded' } })
      throw new Error('connection reset')
    })
    const result = await mounted.run({ force: true })
    assert.equal(result.ok, true)
    assert.equal(result.usable, 1)
    assert.deepEqual(result.removed, ['gone/stale'])

    const written = state.override.providers[CC_ROUTE].models
    assert.deepEqual(written.map((m) => m.id), ['cc/old'],
      'a previously usable model survives a hiccup; a never-proven one is not onboarded')
    // "A hiccup is not evidence the model is gone": the configured entry is
    // the only source of capacities the relay does not publish, so it must be
    // carried verbatim rather than rebuilt from the listing.
    assert.deepEqual(written[0], oldEntry)
  })
})

// ── regression: a state-less first run keeps the route's own models ───────

test('commandcode: a state-less first run keeps a configured model through a hiccup', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    // No state file exists, so the catalog cache is empty. The usable set used
    // to be seeded from cached ids only, which meant a route-configured model
    // failing its first probe was written out of the catalog by one 500 —
    // exactly what the "a hiccup is not evidence the model is gone" rule
    // forbids. The route's own ids must be seed candidates too.
    const existing = {
      id: 'cc/existing',
      name: 'Existing Name',
      contextWindow: 64000,
      maxTokens: 2048,
      input: ['text'],
    }
    const route = {
      api: 'openai-completions',
      baseURL: 'https://cc.example/v1',
      models: [existing],
    }
    const relay = fakeRelay({
      models: [
        { id: 'cc/existing', name: 'Advertised Existing' },
        { id: 'cc/new-ok', name: 'New Ok', context_length: 32000 },
      ],
      probe: (id) => (id === 'cc/existing'
        ? response(500, { error: { message: 'upstream exploded' } })
        : response(200, { choices: [] })),
    })
    const { state, mounted } = mountFor(mod, { route, relay })

    const result = await mounted.run({ force: true })

    assert.equal(result.ok, true)
    assert.equal(result.usable, 2, 'the configured model plus the new working one')
    assert.deepEqual(result.removed, [], 'a 500 is a hiccup, not a removal')
    assert.deepEqual(result.added, ['cc/new-ok'])

    const written = state.override.providers[CC_ROUTE].models
    assert.deepEqual(written.map((m) => m.id), ['cc/existing', 'cc/new-ok'])
    // The route entry is the only source of capacities the relay does not
    // publish, so surviving a hiccup must preserve it verbatim.
    assert.deepEqual(written[0], existing)
    assert.deepEqual(written[1], {
      id: 'cc/new-ok',
      name: 'New Ok',
      input: ['text'],
      contextWindow: 32000,
    })
  })
})

// ── the 12h trust window ─────────────────────────────────────────────────

test('commandcode: an unchanged catalog inside the trust window probes nothing', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] }
    const relay = fakeRelay({
      models: [{ id: 'cc/a', name: 'A' }, { id: 'cc/b', name: 'B' }],
      probe: () => response(200, { choices: [] }),
    })
    const { state, mounted } = mountFor(mod, { route, relay })

    const first = await mounted.run({ force: true })
    assert.equal(first.ok, true)
    assert.equal(first.usable, 2)
    assert.equal(relay.probed.length, 2)
    assert.equal(state.editCalls, 1)

    // Same listing, no force: the fingerprint matches the cache and the cache
    // is younger than CATALOG_TRUST_MS, so every id is reused, not re-probed.
    const second = await mounted.run({ trigger: 'scheduled' })
    assert.equal(relay.probed.length, 2, 'no probe may be sent inside the trust window')
    assert.equal(second.ok, true)
    assert.equal(second.probed, 0)
    assert.equal(second.usable, 2)
    assert.equal(second.changed, false)
    assert.equal(state.editCalls, 1, 'an identical catalog must not rewrite the config')
  })
})

// ── listing only ─────────────────────────────────────────────────────────

test('commandcode: listOnly reads /models and touches neither chat nor config', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = {
      api: 'openai-completions',
      baseURL: 'https://cc.example/v1',
      models: [{ id: 'cc/kept', name: 'Kept' }],
    }
    const relay = fakeRelay({
      models: [{ id: 'cc/kept', name: 'Kept' }, { id: 'cc/a' }, { id: 'cc/b' }],
      probe: () => {
        throw new Error('listOnly must never probe')
      },
    })
    const { state, mounted } = mountFor(mod, { route, relay })

    const result = await mounted.run({ listOnly: true })

    assert.equal(result.started, true)
    assert.equal(result.ok, true)
    assert.equal(result.listOnly, true)
    assert.equal(result.total, 3)
    assert.equal(result.probed, 0)
    assert.equal(result.changed, false)
    assert.equal(relay.probed.length, 0, 'no /chat/completions request may be made')
    assert.deepEqual(relay.urls.map((u) => u.replace('https://cc.example/v1', '')), ['/models'])
    assert.equal(state.editCalls, 0, 'a listing refresh must not rewrite the catalog')

    const view = mounted.status()
    assert.deepEqual(view.counts, {
      total: 3, ok: 0, dead: 0, slow: 0, excluded: 0, inConfig: 1,
    })
    // Nothing was probed, so no verdict may be invented for the listed ids.
    assert.ok(view.models.every((m) => m.kind === 'unknown'))
  })
})

// ── a 401 is a credential fault, not a catalog verdict ───────────────────

test('commandcode: HTTP 401 aborts the run without writing the catalog', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = {
      api: 'openai-completions',
      baseURL: 'https://cc.example/v1',
      models: [{ id: 'cc/keep', name: 'Keep' }],
    }
    const relay = fakeRelay({
      models: [{ id: 'cc/keep', name: 'Keep' }, { id: 'cc/other' }],
      probe: () => response(401, { error: { message: 'invalid api key' } }),
    })
    const { state, mounted } = mountFor(mod, { route, relay })

    const result = await mounted.run({ force: true })

    assert.equal(result.started, true)
    assert.equal(result.ok, false)
    assert.match(result.error, /401|鉴权/)
    assert.equal(state.editCalls, 0, 'a bad key must not be able to shrink the catalog')
    assert.deepEqual(state.providers[CC_ROUTE].models, [{ id: 'cc/keep', name: 'Keep' }])

    // The failure row is persisted so the settings card can show why the last
    // refresh did nothing.
    const persisted = JSON.parse(readFileSync(join(dir, STATE_NAME), 'utf8'))
    assert.equal(persisted.lastRun.ok, false)
    assert.match(persisted.lastRun.error, /401|鉴权/)
    assert.equal(mounted.status().lastRun.ok, false)
  })
})

// ── regression: 401 is not a model verdict and must stop the pass ─────────

test('commandcode: 401 stores no verdict and stops before the rest of the queue', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] }
    // The module probes with PROBE_CONCURRENCY workers; read the constant from
    // the source so "at most one in-flight batch" is not restated by hand.
    const concurrency = Number(/PROBE_CONCURRENCY = (\d+)/.exec(
      readFileSync(new URL('../commandcode.js', import.meta.url), 'utf8'))[1])
    assert.ok(Number.isInteger(concurrency) && concurrency > 0)
    // One model more than a full batch: a probe past the first batch proves the
    // pass walked the queue instead of stopping at the first 401.
    const advertised = Array.from({ length: concurrency + 3 }, (_unused, i) => ({ id: `cc/m${i}` }))
    const relay = fakeRelay({
      models: advertised,
      probe: () => response(401, { error: { message: 'invalid api key' } }),
    })
    const { state, mounted } = mountFor(mod, { route, relay })

    const result = await mounted.run({ force: true })

    assert.equal(result.ok, false)
    assert.match(result.error, /401|鉴权/)
    assert.equal(state.editCalls, 0, 'a bad key must not write the catalog')

    // Requests already in flight cannot be recalled, but nothing after that
    // first batch may be issued: 9 advertised models, so fewer than 9 probes
    // proves the pass stopped early instead of walking the whole queue.
    assert.ok(relay.probed.length >= 1)
    assert.ok(relay.probed.length < advertised.length,
      `the pass must stop early (${relay.probed.length}/${advertised.length} probes)`)
    assert.ok(relay.probed.length <= concurrency,
      `at most one in-flight batch may be issued (${relay.probed.length} > ${concurrency})`)

    // 401 is a credential fault, not a model verdict. Storing it as "slow"
    // would make the settings card blame the models for a bad key.
    const view = mounted.status()
    assert.equal(view.lastRun.ok, false)
    for (const { id } of relay.probed) {
      const row = view.models.find((m) => m.id === id)
      assert.ok(!row || row.kind === 'unknown',
        `${id} must have no verdict after a 401 (got ${row?.kind})`)
    }
    assert.ok(view.models.every((m) => m.kind !== 'slow'), 'no 401 may surface as slow')

    // The persisted verdict map must not resurrect "slow" after a restart.
    const persisted = JSON.parse(readFileSync(join(dir, STATE_NAME), 'utf8'))
    for (const { id } of relay.probed) {
      assert.notEqual(persisted.models?.[id]?.kind, 'slow', `${id} must not persist as slow`)
    }
  })
})

// ── status(): counts and the unknown verdict ─────────────────────────────

test('commandcode: status() reports counts and a listed-but-unprobed id is unknown', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] }
    const relay = fakeRelay({
      models: [{ id: 'cc/ok' }, { id: 'cc/dead' }, { id: 'cc/slow' }],
      probe: (id) => {
        if (id === 'cc/ok') return response(200, { choices: [] })
        if (id === 'cc/dead') return response(403, { error: { message: 'not in plan' } })
        return response(500, { error: { message: 'upstream exploded' } })
      },
    })
    const { mounted } = mountFor(mod, { route, relay })

    const result = await mounted.run({ force: true })
    assert.equal(result.ok, true)

    const view = mounted.status()
    // Actual `counts` shape: ok counts ok+carried, dead/slow/excluded are the
    // negative verdicts, inConfig is how many ids the route currently lists.
    assert.deepEqual(view.counts, {
      total: 3, ok: 1, dead: 1, slow: 1, excluded: 0, inConfig: 1,
    })
    assert.equal(view.lastRun.ok, true)
    const byId = new Map(view.models.map((m) => [m.id, m]))
    assert.equal(byId.get('cc/ok').kind, 'ok')
    assert.equal(byId.get('cc/dead').kind, 'dead')
    assert.equal(byId.get('cc/slow').kind, 'slow')

    // A listing-only refresh can advertise an id nobody has ever probed. It
    // must surface as unknown — guessing "ok" would put an unproven model in
    // front of the user.
    relay.setModels([{ id: 'cc/ok' }, { id: 'cc/dead' }, { id: 'cc/slow' }, { id: 'cc/ghost', name: 'Ghost' }])
    const listed = await mounted.run({ listOnly: true })
    assert.equal(listed.ok, true)

    const after = mounted.status()
    assert.equal(after.models.find((m) => m.id === 'cc/ghost').kind, 'unknown')
    assert.deepEqual(after.counts, {
      total: 4, ok: 1, dead: 1, slow: 1, excluded: 0, inConfig: 1,
    })
  })
})

// ── token-limit parameter retry ──────────────────────────────────────────

test('commandcode: a token-limit 400 is retried with max_tokens before it counts', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const route = { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] }
    const rejection = { error: { message: 'Unsupported parameter: max_completion_tokens' } }
    const relay = fakeRelay({
      models: [{ id: 'cc/retry' }, { id: 'cc/plain-reject' }, { id: 'cc/param-only' }],
      probe: (id, body) => {
        if (id === 'cc/retry') {
          return body.max_completion_tokens === undefined
            ? response(200, { choices: [] })
            : response(400, rejection)
        }
        if (id === 'cc/plain-reject') {
          return response(400, { error: { message: 'model not in plan' } })
        }
        // Always complains about the request shape, never about the model.
        return response(400, { error: { message: 'unsupported parameter: temperature' } })
      },
    })
    const { mounted } = mountFor(mod, { route, relay })

    const result = await mounted.run({ force: true })
    assert.equal(result.ok, true)

    const attempts = (id) => relay.probed.filter((p) => p.id === id)
    // A request-shape complaint says nothing about the model, so the probe
    // tries the other spelling before accepting the status as a verdict.
    assert.deepEqual(attempts('cc/retry').map((p) => p.tokenParam),
      ['max_completion_tokens', 'max_tokens'])
    // A plain 400 (e.g. not in plan) is a model verdict: no retry.
    assert.deepEqual(attempts('cc/plain-reject').map((p) => p.tokenParam), ['max_completion_tokens'])
    // Rejected on parameter grounds under both spellings: stays soft/retryable,
    // so it is not written but also not remembered as dead.
    assert.deepEqual(attempts('cc/param-only').map((p) => p.tokenParam),
      ['max_completion_tokens', 'max_tokens'])

    const written = mounted.status().models
    assert.equal(result.usable, 1)
    assert.deepEqual(written.filter((m) => m.kind === 'ok').map((m) => m.id), ['cc/retry'])
    assert.equal(written.find((m) => m.id === 'cc/plain-reject').kind, 'dead')
    assert.equal(written.find((m) => m.id === 'cc/param-only').kind, 'slow')
  })
})

// ── shared catalog helpers ───────────────────────────────────────────────

test('catalog: classification, trust window and capacity omission stay documented', () => {
  // 400/403/404 are model-level refusals; 429/5xx/network are transient.
  assert.equal(classifyStatus(200), 'ok')
  assert.equal(classifyStatus(401), 'auth')
  assert.equal(classifyStatus(403), 'hard')
  assert.equal(classifyStatus(429), 'soft')
  assert.equal(classifyStatus(0), 'soft')

  const nowMs = Date.now()
  const plan = planCatalog({
    advertisedIds: ['a/one', 'a/two'],
    prevUsable: ['a/one'],
    force: false,
    cacheAt: nowMs - 1000,
    cacheFingerprint: 'fp',
    fingerprint: 'fp',
    now: nowMs,
  })
  assert.equal(plan.trusted, true)
  assert.deepEqual(plan.probe, ['a/two'])
  assert.deepEqual(plan.carry, ['a/one'])
  assert.ok(CATALOG_TRUST_MS >= 60 * 60 * 1000, 'the trust window is measured in hours')

  // llm-pi-ai rejects capacities that are present but not a positive integer,
  // so an unpublished limit must be omitted, not written as null.
  assert.deepEqual(toModel({ id: 'a/b', name: 'B', context_length: 0 }), {
    id: 'a/b', name: 'B', input: ['text'],
  })
  assert.equal(toModel({ id: 'a/b', context_length: 1000 }).contextWindow, 1000)
})

// ── module surface ───────────────────────────────────────────────────────

test('commandcode: the mount exposes exactly run/status/abort/dispose', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    assert.equal(mod.default, undefined, 'named exports only')
    assert.equal(mod.CC_ROUTE, CC_ROUTE)
    assert.equal(typeof mod.mountCommandCode, 'function')

    const relay = fakeRelay({ models: [] })
    const { mounted } = mountFor(mod, {
      route: { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] },
      relay,
    })
    assert.deepEqual(Object.keys(mounted).sort(),
      ['abort', 'applySelection', 'clearLogs', 'dispose', 'run', 'status'])
    for (const name of ['run', 'status', 'abort', 'dispose']) {
      assert.equal(typeof mounted[name], 'function', `mounted.${name} missing`)
    }
  })
})

// ── adaptive route discovery (by URL, not by name) ─────────────────────────

test('commandcode: the route is identified by baseURL, not by the provider key', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const relay = fakeRelay({
      models: [{ id: 'cc/rename-ok', name: 'Renamed OK' }],
      probe: () => response(200, { choices: [] }),
    })
    const { state, mounted } = mountFor(mod, {
      others: {
        'my-cc-gateway': {
          api: 'openai-completions',
          baseURL: 'https://api.commandcode.ai/provider/v1',
          models: [],
        },
      },
      relay,
    })

    const result = await mounted.run({ trigger: 'test', force: true })

    assert.equal(result.ok, true)
    assert.equal(state.editCalls, 1)
    const written = state.override.providers['my-cc-gateway']
    assert.deepEqual(written.models.map((m) => m.id), ['cc/rename-ok'],
      'the write lands under the key the URL match discovered')
  })
})

test('commandcode: an unconfigured route names the baseURL to configure', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const { mounted } = mountFor(mod, {
      others: { 'opencode-go': { baseURL: 'https://opencode.ai/zen/go/v1' } },
    })
    const snap = await mounted.status()
    assert.match(snap.routeError, /api\.commandcode\.ai\/provider\/v1/,
      'the reminder carries the canonical URL')
  })
})

// ── subscription quota (undocumented /alpha endpoints) ─────────────────────

function okJson(value) {
  return { ok: true, status: 200, text: async () => JSON.stringify(value) }
}

/** A relay answering the /alpha quota endpoints with a realistic shape. */
function alphaRelay() {
  const calls = []
  return {
    calls,
    async fetch(url) {
      const target = String(url)
      calls.push(target)
      if (target.endsWith('/alpha/whoami')) {
        return okJson({ user: { id: 'u1', name: 'U', userName: 'un' }, org: { id: 'org1' } })
      }
      if (target.endsWith('/alpha/billing/credits')) {
        return okJson({
          credits: { monthlyCredits: 30, purchasedCredits: 5, freeCredits: 2, planId: 'individual-pro' },
          windowLimits: {
            fiveHour: { used: 4, cap: 10, exceeded: false, resetAt: Date.now() + 3_600_000 },
            weekly: { used: 10, cap: 100, exceeded: false, resetAt: Date.now() + 5 * 86_400_000 },
          },
        })
      }
      if (target.endsWith('/alpha/billing/subscriptions')) {
        return okJson({
          data: {
            planId: 'individual-pro', status: 'active',
            currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000).toISOString(),
            cancelAtPeriodEnd: false,
          },
        })
      }
      if (target.endsWith('/alpha/usage/summary')) {
        return okJson({
          data: {
            totalCount: 128, successRate: 0.98, completedCount: 125, failedCount: 3,
            totalTokensIn: 44_000, totalTokensOut: 9_500, totalCredits: 12.5, periodBasis: 'billing',
          },
        })
      }
      throw new Error(`unexpected URL ${target}`)
    },
  }
}

/** Poll status() until the background quota fetch lands (or the deadline). */
async function settleQuota(mounted, predicate) {
  const deadline = Date.now() + 2_000
  let snap = null
  while (Date.now() < deadline) {
    snap = mounted.status().quota
    if (snap && (!predicate || predicate(snap))) return snap
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return snap
}

test('commandcode: quota rides status() from the /alpha endpoints', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const relay = alphaRelay()
    const route = { api: 'openai-completions', baseURL: 'https://api.commandcode.ai/provider/v1', models: [] }
    const { mounted } = mountFor(mod, { route, relay })

    const snap = await settleQuota(mounted, (q) => q.state === 'ok')

    assert.ok(snap && snap.state === 'ok', 'the background quota fetch lands')
    assert.equal(snap.balance.monthly, 30)
    assert.equal(snap.balance.purchased, 5)
    assert.equal(snap.plan.name, 'Pro', 'the plan maps through the known-plans table')
    assert.equal(snap.plan.monthlyCredits, 30)
    assert.ok(snap.windows.fiveHour && snap.windows.fiveHour.cap === 10)
    assert.ok(snap.windows.weekly && snap.windows.weekly.cap === 100)
    assert.equal(snap.usage.totalCount, 128, 'the billing-period summary rides along')
    assert.equal(snap.usage.totalCredits, 12.5)
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(snap.windows.fiveHour.resetAt),
      'epoch reset times reach the client as ISO strings')
    assert.match(relay.calls[0], /\/alpha\/whoami$/)
    assert.ok(relay.calls.some((u) => u.includes('/alpha/billing/subscriptions?orgId=org1')),
      'the subscription lookup carries whoami\'s orgId')

    // TTL: further status() calls within the window re-hit nothing.
    const callsAfterFirst = relay.calls.length
    mounted.status()
    mounted.status()
    assert.equal(relay.calls.length, callsAfterFirst, 'the TTL gates repeated fetches')
  })
})

test('commandcode: quota without a configured route reports the reminder, not a crash', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const relay = alphaRelay()
    const { mounted } = mountFor(mod, { relay })
    mounted.status()
    const snap = await settleQuota(mounted, (q) => q.state === 'error')
    assert.ok(snap && snap.state === 'error')
    assert.match(snap.error, /commandcode 路由/, 'the error names the missing route')
    assert.equal(relay.calls.filter((u) => u.includes('/alpha/')).length, 0,
      'no /alpha call may go out without a route')
  })
})

test('commandcode: applySelection rewrites the catalog and keeps the rest out', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const relay = fakeRelay({
      models: [{ id: 'cc/alpha', name: 'Alpha' }, { id: 'cc/beta', name: 'Beta' }],
      probe: () => response(200, { choices: [] }),
    })
    const { state, mounted } = mountFor(mod, {
      route: { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] },
      relay,
    })
    await mounted.run({ trigger: 'test', force: true })
    assert.deepEqual(state.override.providers[CC_ROUTE].models.map((m) => m.id),
      ['cc/alpha', 'cc/beta'])

    const result = await mounted.applySelection(['cc/beta'])
    assert.equal(result.ok, true)
    assert.deepEqual(state.override.providers[CC_ROUTE].models.map((m) => m.id),
      ['cc/beta'], 'the unchecked id leaves the catalog')
    const snap = mounted.status()
    assert.deepEqual(snap.excluded, ['cc/alpha'])
    assert.ok(snap.logs.some((line) => line.message.includes('已按选择写入')),
      'the CC log records the save')

    // A later full run keeps the excluded id out of the write.
    await mounted.run({ trigger: 'test', force: true })
    assert.deepEqual(state.override.providers[CC_ROUTE].models.map((m) => m.id),
      ['cc/beta'], 'the exclusion survives a refresh')
  })
})

test('commandcode: an abnormal (slow) model can be selected and saved', async () => {
  await inScratchDir(async (dir) => {
    const mod = await loadCommandCode(dir)
    const relay = fakeRelay({
      models: [{ id: 'cc/ok', name: 'OK' }, { id: 'cc/slow', name: 'Slow' }, { id: 'cc/dead', name: 'Dead' }],
      probe: (id) => {
        if (id === 'cc/ok') return response(200, { choices: [] })
        if (id === 'cc/slow') return response(500, { error: { message: 'upstream exploded' } })
        return response(404, { error: { message: 'not found' } })
      },
    })
    const { state, mounted } = mountFor(mod, {
      route: { api: 'openai-completions', baseURL: 'https://cc.example/v1', models: [] },
      relay,
    })
    await mounted.run({ trigger: 'test', force: true })
    const slow = mounted.status().models.find((m) => m.id === 'cc/slow')
    assert.equal(slow.kind, 'slow', 'the 500 model is classified as abnormal')
    assert.deepEqual(state.override.providers[CC_ROUTE].models.map((m) => m.id), ['cc/ok'],
      'the abnormal unconfigured model is not written automatically')

    const result = await mounted.applySelection(['cc/slow'])
    assert.equal(result.ok, true, 'the abnormal model can be selected')
    assert.deepEqual(state.override.providers[CC_ROUTE].models.map((m) => m.id), ['cc/slow'])
    await mounted.run({ trigger: 'test', force: true })
    assert.deepEqual(state.override.providers[CC_ROUTE].models.map((m) => m.id), ['cc/slow'],
      'the configured abnormal model survives the next refresh')
  })
})
