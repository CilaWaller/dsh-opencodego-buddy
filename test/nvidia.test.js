import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildModels,
  classifyStatus,
  collectIds,
  displayName,
  methodGap,
  modelsSignature,
  mountNvidia,
  NV_ROUTE,
  sanitizeResults,
  usableIds,
  vendorOf,
} from '../nvidia.js'
import * as nvidiaModule from '../nvidia.js'
import { METHODS, METHOD_NAMES } from '../methods.js'
import { NV_METHODS, NV_METHOD_NAMES } from '../nv-methods.js'
import { FREE_METHODS, FREE_METHOD_NAMES } from '../free-methods.js'
import { TYPERT } from '../typert.host.js'

// ── classification ────────────────────────────────────────────────────────

test('nv status: retirement and missing chat endpoint are terminal', () => {
  assert.equal(classifyStatus(200), 'ok')
  assert.equal(classifyStatus(401), 'auth')
  assert.equal(classifyStatus(410), 'dead') // model reached end of life
  assert.equal(classifyStatus(404), 'dead') // no chat endpoint for this account
  assert.equal(classifyStatus(400), 'dead')
  assert.equal(classifyStatus(422), 'dead')
  assert.equal(classifyStatus(429), 'slow')
  assert.equal(classifyStatus(500), 'slow')
  assert.equal(classifyStatus(0), 'slow')
})

test('nv names: display name and vendor come from the id', () => {
  assert.equal(displayName('nvidia/nemotron-3.5-lightning-30b-a3b'), 'Nemotron 3.5 Lightning 30b A3b')
  assert.equal(displayName('z-ai/glm-5.3-flash'), 'Glm 5.3 Flash')
  assert.equal(displayName(''), '')
  assert.equal(vendorOf('nvidia/x'), 'nvidia')
  assert.equal(vendorOf('bare-model'), '')
})

// ── what gets probed and kept ─────────────────────────────────────────────

test('nv collectIds: listing first, then route-only ids, no duplicates', () => {
  assert.deepEqual(
    collectIds(['a/1', 'a/2'], ['a/2', 'z/9']),
    ['a/1', 'a/2', 'z/9'],
  )
  assert.deepEqual(collectIds([], []), [])
  assert.deepEqual(collectIds(['a/1', '', null], [null]), ['a/1'])
})

test('nv usableIds: 2xx passes, terminal verdicts never do', () => {
  const results = {
    'a/1': { kind: 'ok' },
    'a/2': { kind: 'dead' },
  }
  assert.deepEqual(usableIds({ results, configuredIds: [], order: ['a/1', 'a/2'] }), ['a/1'])
})

test('nv usableIds: a transient failure keeps only a model already in the route', () => {
  const results = {
    'a/1': { kind: 'slow' },
    'a/2': { kind: 'slow' },
    'a/3': { kind: 'ok' },
  }
  // a/1 stays because it was serving; a/2 is not onboarded on a failed probe.
  assert.deepEqual(
    usableIds({ results, configuredIds: ['a/1'], order: ['a/1', 'a/2', 'a/3'] }),
    ['a/1', 'a/3'],
  )
})

test('nv usableIds: an unprobed id is never kept', () => {
  assert.deepEqual(usableIds({ results: {}, configuredIds: ['a/1'], order: ['a/1'] }), [])
})

test('nv usableIds: order follows the probe order', () => {
  const results = { 'a/1': { kind: 'ok' }, 'a/2': { kind: 'ok' } }
  assert.deepEqual(usableIds({ results, order: ['a/2', 'a/1'] }), ['a/2', 'a/1'])
})

// ── what gets written ─────────────────────────────────────────────────────

test('nv buildModels: an existing entry keeps every field it already had', () => {
  const existing = [{
    id: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    name: 'Nemotron 3.5 Lightning 30B A3B',
    contextWindow: 262144,
    maxTokens: 262144,
    input: ['text'],
    reasoningEfforts: false,
    compat: { supportsStore: false },
  }]
  const [entry] = buildModels({ ids: [existing[0].id], existing })
  assert.deepEqual(entry, existing[0])
  assert.notEqual(entry, existing[0], 'must be a copy, not the caller object')
})

test('nv buildModels: a new entry declares only what it can support', () => {
  const [entry] = buildModels({
    ids: ['z-ai/glm-5.3-flash'],
    existing: [],
    advertised: [{ id: 'z-ai/glm-5.3-flash', modalities: { input: ['text', 'image'] } }],
  })
  assert.equal(entry.id, 'z-ai/glm-5.3-flash')
  assert.equal(entry.name, 'Glm 5.3 Flash')
  assert.deepEqual(entry.input, ['text', 'image'])
  // No invented capacities: pi-ai's route defaults apply instead.
  assert.equal(entry.contextWindow, undefined)
  assert.equal(entry.maxTokens, undefined)
})

test('nv buildModels: a listing without modalities leaves input unset', () => {
  const [entry] = buildModels({ ids: ['a/b'], existing: [], advertised: [{ id: 'a/b' }] })
  assert.equal(entry.input, undefined)
})

test('nv signature: unchanged lists compare equal, a renamed entry does not', () => {
  const a = [{ id: 'a/b', name: 'A B', input: ['text'], contextWindow: 1000 }]
  assert.equal(modelsSignature(a), modelsSignature([{ ...a[0] }]))
  assert.notEqual(modelsSignature(a), modelsSignature([{ ...a[0], name: 'A B C' }]))
  // A string entry and `{ id }` describe the same written model: buildModels
  // accepts both from the route, so they must compare equal. They used to
  // encode differently, which made every first pass after a shape change
  // report "changed" and rewrite the whole config for nothing.
  assert.equal(modelsSignature(['a/b']), modelsSignature([{ id: 'a/b' }]))
  assert.notEqual(modelsSignature(['a/b']), modelsSignature([{ id: 'a/c' }]))
})

// ── persisted verdicts ────────────────────────────────────────────────────

test('nv state: a week-old verdict is dropped, a fresh one is kept', () => {
  const nowMs = Date.now()
  const cleaned = sanitizeResults({
    'keep/ok': { kind: 'ok', at: nowMs - 60 * 60 * 1000, status: 200, ms: 900 },
    'drop/old': { kind: 'ok', at: nowMs - 8 * 24 * 60 * 60 * 1000 },
    'bad/at': { kind: 'ok', at: 'nope' },
    '': { kind: 'ok', at: nowMs },
  }, nowMs)
  assert.deepEqual(Object.keys(cleaned), ['keep/ok'])
  assert.equal(cleaned['keep/ok'].ms, 900)
})

test('nv state: an unknown kind degrades to slow instead of being trusted', () => {
  assert.equal(sanitizeResults({ 'a/b': { kind: 'weird', at: Date.now() } })['a/b'].kind, 'slow')
})

test('nv state: corrupt input yields an empty map', () => {
  assert.deepEqual(sanitizeResults(null), {})
  assert.deepEqual(sanitizeResults('nope'), {})
})

// ── the panel is deliberately small ───────────────────────────────────────

test('nv methods: the surface is exactly one action and one read', () => {
  assert.deepEqual(NV_METHOD_NAMES, ['refresh', 'status'])
  assert.equal(new Set(NV_METHOD_NAMES).size, NV_METHOD_NAMES.length)
  for (const gone of ['abort', 'probeOne', 'apply', 'setSchedule', 'clearLogs']) {
    assert.ok(!NV_METHOD_NAMES.includes(gone), `${gone} should have been removed`)
  }
})

test('nv methods: neither method takes arguments', () => {
  for (const method of NV_METHODS) {
    assert.deepEqual(method.params, [], `${method.method} must take no parameters`)
  }
})

test('typert: one manifest carries both namespaces, ids unique', () => {
  const ids = TYPERT.invocations.map((i) => i.id)
  assert.equal(new Set(ids).size, ids.length, 'duplicate invocation id')
  const byNamespace = new Map()
  for (const invocation of TYPERT.invocations) {
    byNamespace.set(invocation.namespace, (byNamespace.get(invocation.namespace) ?? 0) + 1)
  }
  assert.deepEqual([...byNamespace.keys()].sort(), ['amdprobe', 'nvprobe', 'ogrefresh', 'snprobe'])
  assert.equal(byNamespace.get('ogrefresh'), METHODS.length)
  assert.equal(byNamespace.get('nvprobe'), FREE_METHODS.length)
  assert.equal(byNamespace.get('amdprobe'), FREE_METHODS.length)
  assert.equal(byNamespace.get('snprobe'), FREE_METHODS.length)
})

test('typert: each namespace targets its own service', () => {
  for (const invocation of TYPERT.invocations) {
    if (invocation.namespace === 'ogrefresh') {
      assert.equal(invocation.service, 'ogRefreshPanel')
    } else {
      assert.match(invocation.service, /ProbePanel$/)
    }
  }
})

// ── contracts ─────────────────────────────────────────────────────────────

test('contract: every declared method is implemented by its service', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const freeSource = readFileSync(new URL('../free-probe.js', import.meta.url), 'utf8')

  const serviceBody = (text) => {
    const start = text.indexOf('const service = {')
    assert.ok(start > 0, 'no service object literal')
    return text.slice(start, text.indexOf('\n  }\n', start))
  }

  // Inside the literal a method is a definition, a shorthand property, or an
  // alias — all three are implementations.
  const og = serviceBody(source)
  for (const name of METHOD_NAMES) {
    assert.match(og, new RegExp(`\\n    (?:async )?${name}(?:\\(|,|:)`),
      `ogRefreshPanel does not implement ${name}`)
  }
  const nv = serviceBody(freeSource)
  for (const name of FREE_METHOD_NAMES) {
    assert.match(nv, new RegExp(`\\n    (?:async )?${name}(?:\\(|,|:)`),
      `nvProbePanel does not implement ${name}`)
  }
})

test('contract: the client declares exactly both host method tables', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const declared = (prefix) => [...client.matchAll(new RegExp(`${prefix}\\('([A-Za-z0-9_]+)'`, 'g'))]
    .map((m) => m[1])
    .sort()
  assert.deepEqual(declared('desc'), [...METHOD_NAMES].sort())
  assert.match(client, /\['refresh', 'status', 'applySelection'\]\.map\(\(method\) => freeDesc\(ns, service, method\)\)/)
  assert.deepEqual(['refresh', 'status', 'applySelection'].sort(), [...FREE_METHOD_NAMES].sort())
})

test('contract: both namespaces mount in ONE contribution', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // `$mount` rejects a second contribution from the same package, and that
  // failure once rolled back the settings-page registration — the panel
  // vanished from Settings entirely.
  const mounts = [...client.matchAll(/ctx\.remote\.\$mount\(([A-Za-z0-9_]+)\)/g)].map((m) => m[1])
  assert.deepEqual(mounts, ['MOUNT_CONTRIBUTION'], 'exactly one $mount call')
  assert.match(client, /\.\.\.REMOTE_CONTRIBUTION\.descriptors/)
  assert.match(client, /\['nvprobe', 'nvProbePanel'\][\s\S]*?\['refresh', 'status', 'applySelection'\]\.map\(\(method\) => freeDesc\(ns, service, method\)\)/)
})

test('contract: the page is registered before and independently of the mount', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const mountAt = client.indexOf('ctx.remote.$mount(MOUNT_CONTRIBUTION)')
  const registerAt = client.indexOf("ctx.slots.inject('settings.section'")
  assert.ok(registerAt > 0 && mountAt > 0, 'both steps must exist')
  assert.ok(registerAt < mountAt, 'settings.section must register before the mount')
  // A mount rejection must be swallowed, not returned from apply().
  assert.match(client, /\.catch\(\(error\) => \{\s*console\.error\('\[opencodego-buddy\] Remote 挂载失败/)
})

test('contract: the host mounts the nvidia service beside opencode-go', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(source, /mountFreeProbe\(ctx, \{/)
  assert.match(source, /const NVIDIA_SERVICE_KEY = 'nvProbePanel'/)
  assert.match(source, /const NVIDIA_NAMESPACE = 'nvprobe'/)
  // A failed NVIDIA mount must not take the opencode-go half down with it.
  assert.match(source, /NVIDIA 探活面板未挂载/)
})

test('contract: the NVIDIA tab is only mounted while selected', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Mounting it unconditionally would keep a hidden tab polling the host. The
  // props carry the probe action up to the card header (see pages.test.js).
  assert.match(client, /onFree\s*\?\s*h\(NvTab, \{/)
  // The NVIDIA tab badge: the usable-model count rides the tab itself, fed
  // by the page's own report (its data never crosses ogrefresh.status()).
  assert.match(client, /'nv', 'amd', 'sn'\]\.filter\(\(id\) => selection\.includes\(id\)\)/)
})

test('contract: the NVIDIA page shows latency, the point of the table', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const host = readFileSync(new URL('../nvidia.js', import.meta.url), 'utf8')
  assert.match(client, /T\.nvColMs/)
  assert.match(client, /const nvMs = /)
  // Sorting by usability then latency is what makes the table readable.
  assert.match(host, /\.sort\(\(a, b\) => Number\(a\.kind !== 'ok'\) - Number\(b\.kind !== 'ok'\) \|\| a\.ms - b\.ms\)/)
})

test('contract: in-page copy is complete in both languages', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const dictionary = (from, to) => {
    const start = client.indexOf(from)
    const end = client.indexOf(to, start)
    assert.ok(start > 0 && end > start, `cannot isolate ${from}`)
    return client.slice(start, end)
  }
  const zh = dictionary('const ZH = {', 'const EN = {')
  const en = dictionary('const EN = {', '// ── UI language')
  const keysOf = (text) => new Set([...text.matchAll(/^\s{6}([a-zA-Z][A-Za-z0-9]*):/gm)].map((m) => m[1]))
  const zhKeys = keysOf(zh)
  const enKeys = keysOf(en)
  const used = new Set([...client.matchAll(/T\.([A-Za-z][A-Za-z0-9]*)/g)].map((m) => m[1]))
  for (const key of used) {
    assert.ok(zhKeys.has(key), `zh is missing "${key}"`)
    assert.ok(enKeys.has(key), `en is missing "${key}"`)
  }
})

test('contract: theme tokens used by the NVIDIA tab exist', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const css = client.slice(client.indexOf('const css = `'), client.indexOf('const quotaCss = `'))
  for (const ghost of [
    '--dsw-alias-accent',
    '--dsw-alias-success-foreground',
    '--dsw-alias-warning-foreground',
    '--dsw-alias-danger-foreground',
    '--dsw-alias-border-accent',
  ]) {
    assert.ok(!css.includes(ghost), `css uses a token that does not exist: ${ghost}`)
  }
  const primary = css.slice(css.indexOf('.ogr-btn-primary{'), css.indexOf('.ogr-btn-primary{') + 260)
  assert.match(primary, /--dsw-alias-label-on-color/)
  assert.doesNotMatch(primary, /color:var\(--dsw-alias-bg-canvas\)/)
})

test('manifest: the NVIDIA host modules ship with the package', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const file of ['index.js', 'client.js', 'methods.js', 'nv-methods.js', 'nvidia.js', 'typert.host.js', 'cordis.patch.yml', 'icon.svg']) {
    assert.ok(pkg.files.includes(file), `files is missing ${file}`)
  }
  assert.ok(pkg.exports['./typert'] === './typert.host.js')
  assert.ok(pkg.exports['./client'] === './client.js')
})

// ── the method-table drift guard is real ────────────────────────────────────

test('nv drift: a missing method is reported, an implemented table is empty', () => {
  // The old mount hardcoded `missing: []`, so drift was invisible: a renamed
  // method shipped as a silent Remote 404 instead of a log line.
  assert.deepEqual(methodGap([{ method: 'refresh' }, { method: 'status' }], { refresh() {} }), ['status'])
  assert.deepEqual(methodGap([{ method: 'refresh' }], { refresh() {} }), [])
  assert.deepEqual(methodGap(NV_METHODS, {}), ['refresh', 'status'])
  // Degenerate input must not throw at mount time.
  assert.deepEqual(methodGap(null, null), [])
  assert.deepEqual(methodGap([{}], null), [undefined])
})

test('nv drift: the declared table is fully implemented at mount', () => {
  const { service, missing } = mountNvidia(fakeNvCtx().ctx, {
    relay: { fetch: async () => ({ ok: false, status: 500 }) },
  })
  assert.deepEqual(missing, [], `service must implement every NV_METHODS entry`)
  for (const name of NV_METHOD_NAMES) {
    assert.equal(typeof service[name], 'function', `service.${name} missing`)
  }
})

test('nv drift: the gap is computed from the table, not hardcoded', () => {
  const source = readFileSync(new URL('../nvidia.js', import.meta.url), 'utf8')
  assert.match(source, /missing: methodGap\(NV_METHODS, service\)/)
  assert.doesNotMatch(source, /missing: \[\]/)
})

test('nv dispose: the host registers the dispose with the fiber teardown', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  // Without this, an unload leaves a probe that can still write the catalog.
  assert.match(source, /ctx\.effect\(\(\) => \(\) => mounted\.dispose\(\)\)/)
  // …and the run stops mid-flight instead of completing into a write.
  assert.match(readFileSync(new URL('../nvidia.js', import.meta.url), 'utf8'),
    /timeoutSignal\(TIMEOUT_MS, signal\)/)
})

// ── dispose: an unloaded half leaves no running probe ──────────────────────

/**
 * A Cordis context with just enough surface for mountNvidia: a fake editor
 * that records its writes, fake credentials, and a relay whose probe requests
 * hang until the signal aborts — the exact shape of "dispose mid-flight".
 */
function fakeNvCtx({ route = {}, key = 'k' } = {}) {
  const writes = []
  const routes = { nvidia: route }
  const services = {}
  const ctx = {
    configEditor: {
      configuration: () => [{
        entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
        inherited: {},
        override: { providers: { nvidia: route } },
      }],
      async edit(entry, fn) {
        const next = fn({ providers: { nvidia: route } }, {})
        routes.nvidia = next.providers.nvidia
        writes.push(next)
      },
    },
    credentials: { resolve: async () => ({ value: key }) },
    provide: (k, v) => { services[k] = v },
  }
  return { ctx, writes, routes, services }
}

/** A relay whose /models listing answers and whose probes hang on the signal. */
function hangingRelay() {
  const probes = []
  return {
    probes,
    async fetch(url, init) {
      if (String(url).endsWith('/models')) {
        return {
          ok: true, status: 200,
          json: async () => ({ data: [{ id: 'a/1' }, { id: 'a/2' }, { id: 'a/3' }] }),
        }
      }
      probes.push(String(url))
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    },
  }
}

test('nv dispose: an in-flight run stops without writing the catalog', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-nv-dispose-'))
  const prev = process.env.NVIDIA_BUDDY_STATE
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  try {
    const relay = hangingRelay()
    const { ctx, writes } = fakeNvCtx({ route: { models: ['a/1'] } })
    const mounted = mountNvidia(ctx, { relay })
    assert.equal(typeof mounted.dispose, 'function', 'mount must hand back a dispose handle')

    const inflight = mounted.service.refresh()
    // Let the run reach the probe phase.
    for (let i = 0; i < 50 && relay.probes.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(relay.probes.length > 0, 'a probe must be in flight')
    mounted.dispose()

    const result = await inflight
    assert.deepEqual(result, { started: false, reason: 'disposed' })
    assert.equal(writes.length, 0, 'no catalog write may happen after dispose')
    // The verdict file must not be written either.
    assert.throws(() => readFileSync(process.env.NVIDIA_BUDDY_STATE, 'utf8'), /ENOENT/)
    assert.equal(mounted.service.status ? (await mounted.service.status()).running : true, false)
  } finally {
    if (prev === undefined) delete process.env.NVIDIA_BUDDY_STATE
    else process.env.NVIDIA_BUDDY_STATE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nv dispose: status() returns lastRun as a copy, like progress', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-nv-status-'))
  const prev = process.env.NVIDIA_BUDDY_STATE
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  try {
    const relay = {
      fetch: async (url) => (String(url).endsWith('/models')
        ? { ok: false, status: 500 }
        : { ok: false, status: 401, text: async () => '{"error":{"message":"nope"}}' }),
    }
    const { ctx } = fakeNvCtx({ route: { models: ['a/1'] } })
    const mounted = mountNvidia(ctx, { relay })
    // A 401 verdict aborts the run and stores its error row — the tamper
    // target. (Zero models to probe is a benign completed run since
    // "no models to probe" stopped being an error.)
    await mounted.service.refresh()
    const first = await mounted.service.status()
    assert.ok(first.lastRun && first.lastRun.error, 'an error row must be stored')
    first.lastRun.error = 'tampered'
    const second = await mounted.service.status()
    assert.notEqual(second.lastRun.error, 'tampered', 'status() must hand out a copy')
    assert.ok(Object.isFrozen(mounted.service.typertRemote), 'gateway descriptor stays frozen')
  } finally {
    if (prev === undefined) delete process.env.NVIDIA_BUDDY_STATE
    else process.env.NVIDIA_BUDDY_STATE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── the deliberate 401 kind ────────────────────────────────────────────────

test('contract: the auth kind documents that nothing consumes it', () => {
  const source = readFileSync(new URL('../nvidia.js', import.meta.url), 'utf8')
  const fnAt = source.indexOf('export function classifyStatus')
  // Start at the doc comment, not at the keyword: the explanation lives above.
  const block = source.slice(source.lastIndexOf('/**', fnAt), source.indexOf('export function displayName'))
  assert.match(block, /`auth` kind is a dead end by design/)
  assert.match(block, /401 is a credential fault, not a\s*\n\s*\*\s*model verdict/)
  // And the behavior still holds: nothing downstream can mistake it for a
  // model verdict.
  assert.equal(classifyStatus(401), 'auth')
  assert.deepEqual(usableIds({ results: { 'a/1': { kind: 'auth' } }, order: ['a/1'] }), [])
})

// ── module surface ────────────────────────────────────────────────────────

test('nv module: no default export, named imports only', () => {
  assert.equal(nvidiaModule.default, undefined, 'the default export was unused; dropped')
  assert.equal(typeof nvidiaModule.mountNvidia, 'function')
  assert.equal(nvidiaModule.NV_ROUTE, NV_ROUTE)
})

// ── adaptive route discovery (by URL, not by name) ─────────────────────────

test('nv adapt: the route is identified by baseURL, not by the provider key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-nv-adapt-'))
  const prev = process.env.NVIDIA_BUDDY_STATE
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  try {
    const writes = []
    const providers = { 'my-nv': { baseURL: 'https://integrate.api.nvidia.com/v1', models: [] } }
    const relay = {
      fetch: async (url) => (String(url).endsWith('/models')
        ? { ok: true, status: 200, json: async () => ({ data: [{ id: 'nv/renamed' }] }) }
        : { ok: true, status: 200, text: async () => '{"choices":[]}' }),
    }
    const ctx = {
      configEditor: {
        configuration: () => [{
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
          inherited: {},
          override: { providers },
        }],
        async edit(entry, fn) {
          const next = fn({ providers: { ...providers } }, {})
          writes.push(next)
          return next
        },
      },
      credentials: { resolve: async () => ({ value: 'k' }) },
      effect: () => () => {},
      get: () => undefined,
      provide: () => {},
    }
    const mounted = mountNvidia(ctx, { relay })

    const result = await mounted.service.refresh()

    assert.equal(result.started, true)
    assert.equal(result.total, 1)
    const written = writes[0].providers['my-nv']
    assert.ok(Array.isArray(written.models) && written.models[0].id === 'nv/renamed',
      'the write lands under the key the URL match discovered')
  } finally {
    if (prev === undefined) delete process.env.NVIDIA_BUDDY_STATE
    else process.env.NVIDIA_BUDDY_STATE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nv adapt: an unconfigured route names the baseURL to configure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'og-nv-miss-'))
  const prev = process.env.NVIDIA_BUDDY_STATE
  process.env.NVIDIA_BUDDY_STATE = join(dir, 'nv-state.json')
  try {
    const relay = {
      fetch: async () => ({ ok: false, status: 500, text: async () => '' }),
    }
    const ctx = {
      configEditor: {
        configuration: () => [{
          entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
          inherited: {},
          override: { providers: { 'opencode-go': { baseURL: 'https://opencode.ai/zen/go/v1' } } },
        }],
        async edit(entry, fn) { return fn({ providers: {} }, {}) },
      },
      credentials: { resolve: async () => ({ value: 'k' }) },
      effect: () => () => {},
      get: () => undefined,
      provide: () => {},
    }
    const mounted = mountNvidia(ctx, { relay })
    const snap = await mounted.service.status()
    assert.match(snap.routeError, /integrate\.api\.nvidia\.com\/v1/,
      'the reminder carries the canonical URL')
  } finally {
    if (prev === undefined) delete process.env.NVIDIA_BUDDY_STATE
    else process.env.NVIDIA_BUDDY_STATE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
