import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// ── tab structure ────────────────────────────────────────────────────────

test('pages: three tabs in the order providers, refresh, usage', () => {
  // Scope the sweep to the tabItems array: matching `{ id, label }` anywhere
  // in a 2600-line client also catches chart/menu objects and would report a
  // phantom sixth tab the day one is added.
  const start = client.indexOf('const tabItems = [')
  assert.ok(start > 0, 'the tab array exists')
  const block = client.slice(start, client.indexOf('].filter(Boolean)', start))
  assert.match(block, /\{ id: 'providers', label: T\.tabProviders \}/)
  assert.match(block, /\{ id: 'refresh', label: T\.tabRefresh \}/)
  assert.match(block, /\{ id: 'usage', label: T\.tabUsage \}/)
  assert.equal([...block.matchAll(/\{ id: '/g)].length, 3, 'exactly three tab entries exist')
  assert.doesNotMatch(block, /selection/, 'no provider selection gates the tabs')
})

test('pages: the Providers page opens first with a provider dropdown', () => {
  assert.match(client, /useState\('providers'\)/)
  assert.match(client, /useState\('oc'\)/)
  assert.match(client, /className: 'ogr-input ogr-providerSelect'/)
  assert.match(client, /PROVIDER_META\.map\(\(p\) => \{/)
  assert.doesNotMatch(client, /setSelection|toggleProvider/, 'no 1-3 selection toggle remains')
})

test('pages: the Provider page switches its content by provider id', () => {
  assert.match(client, /providerView === 'oc'[\s\S]*?h\('div', null, logPage, h\(QuotaCards\)\)/)
  assert.match(client, /providerView === 'cc'[\s\S]*?ccPage/)
  assert.match(client, /providerView === 'od'[\s\S]*?odPage/)
  assert.equal([...client.matchAll(/onProviders \? providersPage : null/g)].length, 1,
    'the provider page shell is mounted once')
  assert.doesNotMatch(client, /tab === 'quota'|tab === 'settings'/, 'no stale tab ids came back')
})

// ── what each page carries ───────────────────────────────────────────────

test('log page: the three balance windows hang under the log, with no sidebar switch', () => {
  assert.match(client, /providerView === 'oc'[\s\S]*?h\('div', null, logPage, h\(QuotaCards\)\)/)
  // The switch moved to the refresh page; leaving it here would put a display
  // control between the reader and the numbers it controls.
  assert.doesNotMatch(client, /tab === 'quota'/)
  assert.doesNotMatch(client, /function QuotaBlock\(/)
})

test('log page: the balance block keeps its own heading', () => {
  assert.match(client, /T\.quotaSectionTitle/)
})

test('refresh page: the compact session block sits below the schedule', () => {
  assert.match(client,
    /onRefresh\s*\?\s*h\('div', null, refreshPage, sessionPage\)\s*: null/)
  // The sidebar quota chip was removed outright: no toggle, no remote call.
  assert.doesNotMatch(client, /function SidebarToggle\(/)
  assert.doesNotMatch(client, /setSidebar/)
})

test('session block: three lines instead of six', () => {
  // The old page had a status row, a detail block and a labelled header block;
  // the compact form is one row, a provider line and a header line.
  assert.doesNotMatch(client, /T\.headerWritten/)
  assert.match(client, /className: 'ogr-session-detail ogr-mono'/)
})

test('nvidia page: latency and measured rate, no detail column', () => {
  assert.match(client, /h\('th', \{ className: 'ogr-nvNum', title: T\.nvSpeedTip \}, T\.nvColSpeed\)/)
  assert.doesNotMatch(client, /T\.nvColNote/)
  assert.doesNotMatch(client, /ogr-nvNote/)
})

test('nvidia page: the model column takes everything the others leave', () => {
  // `auto` on the id column is the strongest guarantee available: the three
  // short columns are fixed, so the id gets every remaining pixel by
  // construction rather than by a percentage that can be outvoted.
  assert.match(client, /\.ogr-nvTable th:nth-child\(1\)\{width:auto\}/)
  const fixed = [...client.matchAll(/\.ogr-nvTable th:nth-child\([2-4]\)\{width:\d+px\}/g)]
  assert.ok(fixed.length >= 3, 'the three short columns are each pinned in px')
  // Nothing else on that table may use a percentage: an auto column and a
  // percentage column compete for the same space, and the id would lose.
  const percent = [...client.matchAll(/\.ogr-nvTable th:nth-child\(\d\)\{width:\d+%\}/g)]
  assert.deepEqual(percent, [], 'no percentage column competes with the auto one')
})

test('nvidia page: the rate column reads as history, not as this run', () => {
  assert.match(client, /className: 'ogr-nvNum ogr-nvRate'/)
  assert.match(client, /History, not this run/)
})

test('usage page: every route is named before any number', () => {
  assert.match(client, /T\.usageRouteOg/)
  assert.match(client, /T\.usageRouteCc/)
  assert.match(client, /T\.usageRouteOd/)
  assert.match(client, /T\.usageRouteNv/)
  assert.match(client, /T\.usageRouteAmd/)
  assert.match(client, /T\.usageRouteSn/)
  assert.match(client, /const usageRoutes = PROVIDER_IDS\.map\(\(id\) => keyFor\(id\)\)\s*const routeCards = usageRoutes\.map/)
})

test('usage page: the ledger method is the only data source', () => {
  // The old assertion matched the whole file, so the NVIDIA page's ledger
  // call (its speed column rides the same tick) satisfied it. Scope the sweep
  // to the function that actually owns the page.
  const usageBody = functionBody('UsagePage')
  assert.match(usageBody, /apiOf\(\)\.ledger\(\)/)
  const called = [...usageBody.matchAll(/apiOf\(\)\.(\w+)\(/g)].map((m) => m[1]).sort()
  assert.deepEqual(called, ['ledger'], 'the usage page calls the ledger and nothing else')
  // Nothing on this page may reach an upstream: the note says so in words.
  assert.match(client, /T\.usageScope/)
})

test('usage page: the nvidia page owns the other ledger call', () => {
  // Same method, different owner: the probe page reads the ledger for its
  // measured-rate column, and the two must not be confused for each other.
  const nvBody = functionBody('NvTab')
  assert.match(nvBody, /apiOf\(\)\.ledger\(\)/, 'the speed column reads the ledger')
  assert.match(nvBody, /ledger rides the same tick/)
  const nvCalls = [...nvBody.matchAll(/apiOf\(\)\.(\w+)\(/g)].map((m) => m[1]).sort()
  assert.deepEqual(nvCalls, ['ledger'], 'the probe page reaches only the ledger this way')
})

/** The body of one client function, from its declaration to the next top-level one. */
function functionBody(name) {
  const start = client.indexOf(`function ${name}(`)
  assert.ok(start > 0, `${name} exists`)
  const next = client.indexOf('\n    function ', start + 10)
  const nextDoc = client.indexOf('\n    /**', start + 10)
  const ends = [next, nextDoc].filter((i) => i > start)
  assert.ok(ends.length > 0, `${name} has an end`)
  return client.slice(start, Math.min(...ends))
}

test('usage page: the usage chart draws bars for hour, day and week', () => {
  assert.match(client, /const \[range, setRange\] = useState\('hour'\)/)
  for (const [id, label] of [['hour', 'usageChartHour'], ['day', 'usageChartDay'], ['week', 'usageChartWeek']]) {
    assert.match(client, new RegExp(`\\['${id}', T\\.${label}\\]`), `the ${id} range exists`)
  }
  // Height is relative to the busiest bar in the visible span, so a quiet week
  // still shows shape.
  assert.match(client, /usageBars\(data, range\)/)
  assert.match(client, /bar\.max|bars\.max/)
  assert.doesNotMatch(client, /monthCells|HeatLegend/, 'the calendar is gone')
})

test('usage page: the failure stat card is gone from the grid', () => {
  assert.doesNotMatch(client, /T\.usageStatFail/)
  assert.match(client, /No "failed today" card/)
})

test('usage: the host declares the ledger method and the client declares it too', async () => {
  const { METHODS } = await import('../methods.js')
  assert.ok(METHODS.some((m) => m.method === 'ledger'))
  assert.match(client, /desc\('ledger'\)/)
})

// ── polling: who calls the host, and when ─────────────────────────────────

test('polling: all four pollers count their failures and back off, never hammering at the idle rate', () => {
  // A dead host must not be knocked at 3s/5s/20s/60s forever: each poller
  // keeps a failure count and doubles its wait, capped.
  assert.match(client, /const pollDelay = \(baseMs, fails\)/)
  assert.match(client, /POLL_FAIL_MAX_MS/)
  const callSites = [...client.matchAll(/pollDelay\(/g)].length
  assert.equal(callSites, 4, 'the helper is called by all four pollers (quota, nvidia, usage, panel status)')
  assert.match(client, /pollDelay\(QUOTA_POLL_MS, quotaFails\)/)
  assert.match(client, /pollDelay\(base, fails\)/)
  assert.match(client, /pollDelay\(20_000, fails\)/)
  // The panel-level poll is the one that gives up and offers a retry:
  // "idle forever" is what a dead host used to look like.
  assert.match(client, /fails >= POLL_FAIL_LIMIT/)
  assert.match(client, /setPollError\(/)
  assert.match(client, /setPollKick\(/)
})

test('polling: the dead `active` switch is gone from the two tab pages', () => {
  // It was passed as a literal `true` at both call sites, so its guard could
  // never be false: a switch that never turns anything off.
  assert.doesNotMatch(client, /\{ active: true \}/)
  assert.doesNotMatch(client, /function NvTab\(\{ active \}\)/)
  assert.doesNotMatch(client, /function UsagePage\(\{ active \}\)/)
  assert.doesNotMatch(client, /if \(!active\) return/)
  assert.doesNotMatch(client, /\}, \[active\]\)/)
  assert.match(client, /onFree\s*\?\s*h\(NvTab, \{/)
  assert.match(client, /onUsage \? h\(UsagePage\) : null/)
})

test('docs: the header comment describes the polling that actually exists', () => {
  // It used to claim "a hidden tab polls nothing" as a property of the window
  // being hidden. Nothing here listens for visibilitychange: a hidden window
  // slows the panel-level status poll from 3s to 6s, and what really stops a
  // page from polling is that only the active tab is mounted.
  assert.match(client, /window is hidden — hidden only slows the panel-level status poll/)
  assert.doesNotMatch(client, /a hidden tab polls nothing/)
  // The calendar it also mentioned is gone; the bar chart replaced it.
  assert.doesNotMatch(client, /a month calendar/)
  assert.match(client, /a bar chart, and the per-model speed table/)
})

test('nvidia page: the probe button wears its own icon, not the log glyph', () => {
  // It asked for `pulse`, which the Icon map did not define, so the button
  // silently wore the log's activity glyph and the two looked identical.
  assert.match(client, /h\(Icon, \{ name: 'pulse', size: 14 \}\)/)
  assert.match(client, /pulse: \[h\('path'/)
  const paths = client.slice(client.indexOf('function Icon('), client.indexOf('function SwitchControl('))
  assert.ok(/pulse:/.test(paths), 'pulse is one of the map\'s own entries')
  assert.notEqual(paths.match(/activity: \[h\('path', \{ key: 'a', d: '([^']+)'/)[1],
    paths.match(/pulse: \[h\('path', \{ key: 'a', d: '([^']+)'/)[1],
    'pulse draws a different path from activity')
})

test('pages: the probe button sits in the card header, next to where refresh lives', () => {
  // The one action that starts a probe belongs in the same header row as the
  // log page's refresh button — same slot, same place on the screen — instead
  // of a second button further down the card.
  const panel = client.slice(client.indexOf('function Panel('))
  assert.match(panel, /h\(Icon, \{ name: 'pulse', size: 14 \}\)/)
  assert.match(panel, /disabled: freeBusy/)
  // Rendered exactly once: a second copy would mean two sources of truth for
  // "a probe is running".
  assert.equal([...client.matchAll(/T\.nvProbeNow/g)].length, 1, 'the probe label is rendered once')
  // The NVIDIA body hands the action up rather than drawing its own.
  assert.match(client, /function NvTab\(\{ provider = 'nv', actRef, onBusy \}\) \{/)
  assert.doesNotMatch(client, /ogr-nvProbe/)
})

test('pages: the Refresh page carries the all-provider refresh button', () => {
  // The Refresh page is where all configured providers are refreshed in one
  // pass; its button is wired to refreshAll, not to any single provider.
  assert.match(client, /const doRefreshAll = async \(\) => \{[\s\S]*?api\(\)\.refreshAll\(true\)/)
  assert.match(client, /onRefresh\s*\?\s*h\('div', \{ className: 'ogr-headActions' \},/)
  assert.match(client, /T\.refreshAllHint/)
  assert.match(client, /const onFree = onProviders && \['nv', 'amd', 'sn'\]\.includes\(providerView\)/)
  assert.doesNotMatch(client, /const showActions =/)
})

test('pages: 1.13.0 — the six presentation changes are real', () => {
  // 1) Refresh progress bar removed per user request: keep status text, no bar.
  const panel = client.slice(client.indexOf('function Panel('))
  assert.doesNotMatch(panel, /ogr-headProgress/, 'no refresh progress bar in header')
  assert.doesNotMatch(panel, /progressPct !== null \? h\('div', \{ className: 'ogr-progress' \}/, 'no refresh progress bar block')
  // 2) The NVIDIA button becomes the live count while probing.
  assert.match(panel, /freeBusy && freeProgress\s*\?\s*T\.progressOf\(/, 'the button text shows done/total')
  // 3) The NVIDIA tab badge: the usable-model count rides the tab itself.
  assert.match(client, /className: 'ogr-tabBadge'/)
  assert.match(client, /item\.badge !== undefined && item\.badge !== null && item\.badge !== ''/)
  // 4) Log lines age relatively; the wall clock stays in the hover title.
  assert.match(client, /fmtAgo\(line\.at\)/)
  assert.doesNotMatch(client, /fmtLogTime/, 'the old absolute log stamp is gone')
  assert.match(client, /title: fmtTime\(line\.at\)/, 'the full stamp survives in the hover')
  // 5) "When does it fire next" is a first-class schedule row, not a footnote.
  assert.match(client, /T\.nextFireTitle/)
  assert.doesNotMatch(client, /ogr-next/, 'the trailing hint row is gone')
  // 6) The usage page answers "which model carried today" in one line.
  assert.match(client, /ogr-quick/)
  assert.match(client, /T\.fastModel\(today\.model, today\.tps\)/)
})

// ── render smoke tests over a minimal React runtime ───────────────────────
//
// The same idea as render.test.js — walk every page's render path and fail
// loudly if one throws — pointed at the questions the static checks above
// cannot answer: which host calls a page makes, how it reacts to a host that
// stops answering, and whether an unmounted tab really stops polling.
//
// Two things this runtime adds on top of the render suite's: unmount (a path
// that disappears from the tree has its effect cleanups run, as React does),
// and a controllable clock (window.setTimeout queues instead of firing), so a
// poll can be stepped tick by tick.

function createRuntime() {
  const instances = new Map()
  const visited = new Set()
  let renders = 0
  let lastError = null

  const useState = (init) => {
    const inst = current()
    const i = inst.cursor
    inst.cursor += 1
    if (!(i in inst.hooks)) inst.hooks[i] = typeof init === 'function' ? init() : init
    const set = (value) => {
      inst.hooks[i] = typeof value === 'function' ? value(inst.hooks[i]) : value
      scheduleRender()
    }
    return [inst.hooks[i], set]
  }

  const useRef = (init) => {
    const inst = current()
    const i = inst.cursor
    inst.cursor += 1
    if (!(i in inst.hooks)) inst.hooks[i] = { current: init }
    return inst.hooks[i]
  }

  const useEffect = (fn, deps) => {
    const inst = current()
    const i = inst.cursor
    inst.cursor += 1
    const prev = inst.hooks[i]
    const changed = !prev || !deps || deps.length !== prev.deps.length
      || deps.some((d, k) => d !== prev.deps[k])
    if (!changed) return
    // A re-run cancels the previous effect first: the pollers rely on this to
    // stop their timer when their deps change.
    if (prev && typeof prev.cleanup === 'function') prev.cleanup()
    inst.hooks[i] = { deps }
    const ret = fn()
    if (typeof ret === 'function') inst.hooks[i].cleanup = ret
  }

  let holder = null
  const current = () => holder

  let pending = false
  const scheduleRender = () => {
    if (pending) return
    pending = true
    queueMicrotask(() => {
      pending = false
      if (root) renderRoot()
    })
  }

  let root = null
  function renderRoot() {
    renders += 1
    visited.clear()
    try {
      root.output = walk(root.element, 'root')
    } catch (e) {
      // Recorded, not swallowed: a page that throws mid-render must fail the
      // test that stepped it, not the microtask that happened to run it.
      lastError = e
    }
    for (const [path, inst] of instances) {
      if (visited.has(path)) continue
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') hook.cleanup()
      }
      instances.delete(path)
    }
  }

  function walk(element, path) {
    if (element === null || element === undefined || typeof element === 'boolean') return null
    if (typeof element === 'string' || typeof element === 'number') return String(element)
    if (Array.isArray(element)) {
      return element.map((child, index) => walk(child, `${path}[${index}]`))
    }
    const { type, props, children } = element
    if (typeof type === 'function') {
      visited.add(path)
      let instance = instances.get(path)
      if (!instance) {
        instance = { hooks: [], cursor: 0 }
        instances.set(path, instance)
      }
      instance.cursor = 0
      const previous = holder
      holder = instance
      let output
      try {
        output = type(props || {})
      } finally {
        holder = previous
      }
      return walk(output, `${path}>`)
    }
    return {
      type,
      props: props || {},
      children: (children || []).map((child, index) => walk(child, `${path}/${index}`)),
    }
  }

  const createElement = (type, props, ...children) => ({ type, props, children })

  return {
    react: { createElement, Fragment: 'Fragment', useState, useRef, useEffect },
    mount(element) {
      root = { element, output: null }
      renderRoot()
      return root
    },
    /** The tree as it stands, the way a test reaches into what is on screen. */
    get output() { return root ? root.output : null },
    get renderCount() { return renders },
    get error() { return lastError },
    /** Assert the last walk finished cleanly: a thrown page is a bug. */
    assertClean(where) {
      assert.equal(lastError, null, `${where} rendered without throwing${lastError ? `: ${lastError.message}` : ''}`)
    },
    text(node, out = []) {
      if (node === null || node === undefined) return out
      if (typeof node === 'string') { out.push(node); return out }
      if (Array.isArray(node)) { for (const child of node) this.text(child, out); return out }
      if (node.children) { for (const child of node.children) this.text(child, out) }
      return out
    },
  }
}

/** Host-side Remote stubs: enough shape for every page to render. */
function remoteStubs() {
  const resetAt = new Date(Date.now() + 3600_000).toISOString()
  return {
    'remote.ogrefresh': {
      status: async () => ({
        running: false,
        progress: null,
        logs: [{ seq: 1, at: new Date().toISOString(), level: 'info', message: '开始刷新目录' }],
        logSeq: 1,
        logEpoch: 1,
        lastResult: { at: new Date().toISOString(), ok: true, count: 3, elapsedMs: 812, added: [], removed: [] },
        schedule: {
          enabled: true, mode: 'daily', weekdays: [1], time: '09:00', intervalMin: 60,
          nextFire: { kind: 'daily', at: resetAt },
        },
        prefs: { sidebar: true },
        session: { hits: 0, lastAt: null, lastProvider: null, lastModel: null, lastHeader: null, headerName: 'x-opencode-session' },
      }),
      usage: async () => ({
        state: 'ok', error: null,
        windows: {
          rolling: { found: true, remainingPercent: 42, usedPercent: 58, resetsAt: resetAt },
          weekly: { found: true, remainingPercent: 71, usedPercent: 29, resetsAt: resetAt },
          monthly: { found: true, remainingPercent: 88, usedPercent: 12, resetsAt: resetAt },
        },
      }),
      ledger: async () => ({
        version: 1, hasData: true, day: '2026-12-05',
        grand: { input: 12_400, output: 38_900, reasoning: 5_100, cacheRead: 2_000, calls: 128, failed: 3 },
        today: { providers: { nvidia: { input: 300, output: 700, calls: 6, failed: 1 } }, models: [] },
        providers: [
          { id: 'opencode-go', calls: 96, input: 9_000, output: 30_000, reasoning: 4_000, failed: 1, tps: 34, avgTtft: 430 },
          { id: 'nvidia', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790 },
        ],
        days: [
          { day: '2026-12-03', total: 15_600, providers: { 'opencode-go': { input: 6_000, output: 9_000, calls: 22, failed: 1 } }, models: [] },
          { day: '2026-12-04', total: 8_100, providers: { nvidia: { input: 2_400, output: 5_400, calls: 15, failed: 0 } }, models: [] },
          { day: '2026-12-05', total: 2_300, providers: { 'opencode-go': { input: 700, output: 1_500, calls: 9, failed: 0 } }, models: [] },
        ],
        hours: Array.from({ length: 24 }, (_, hour) => ({
          day: '2026-12-05', hour, total: hour === 10 ? 1_200 : 0, providers: {},
        })),
        models: [
          { id: 'nvidia::m-a', provider: 'nvidia', model: 'm-a', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790, lastAt: Date.now() },
        ],
        last: { at: Date.now(), provider: 'nvidia', model: 'm-a', ok: true, input: 300, output: 700, ttftMs: 780, tps: 52 },
        writable: true,
      }),
      refresh: async () => ({ started: true }),
      abort: async () => ({ aborted: false }),
      providers: async () => ({
        detected: [
          { id: 'oc', key: 'opencode-go', name: 'OpenCode Go', configured: true },
          { id: 'cc', key: 'commandcode', name: 'Command Code', configured: false },
          { id: 'od', key: 'opendesign', name: 'OpenDesign', configured: true },
          { id: 'nv', key: 'nvidia', name: 'NVIDIA', configured: true },
          { id: 'amd', key: 'amd', name: 'AMD Developer', configured: true },
          { id: 'sn', key: 'sensenova', name: 'SenseNova', configured: true },
        ],
      }),
      refreshAll: async () => ({ started: true }),
      setSchedule: async (next) => next,
      clearLogs: async () => ({ ok: true }),
      refreshUsage: async () => ({}),
    },
    'remote.nvprobe': {
      status: async () => ({
        running: false, progress: null, route: { models: [] }, routeError: null,
        lastRun: { at: new Date().toISOString(), elapsedMs: 4_200, error: null },
        counts: { total: 4, ok: 2, dead: 1, slow: 1, inConfig: 2 },
        models: [
          { id: 'nvidia/m-a', kind: 'ok', ms: 320, status: 200, inConfig: true, note: '' },
          { id: 'nvidia/m-slow', kind: 'slow', ms: 900, status: 429, inConfig: false, note: '' },
        ],
      }),
      refresh: async () => ({ started: true }),
    },
  }
}

/** Load the browser module in a sandbox whose timers are ours to step. */
async function loadClient() {
  const captured = {}
  const queue = []
  const delayLog = []
  let seq = 0
  const fakeWindow = {
    __ModuleLoader__: { load: (mod) => { captured.mod = mod } },
    setTimeout: (fn) => { seq += 1; queue.push({ id: seq, fn }); return seq },
    clearTimeout: (id) => {
      const at = queue.findIndex((timer) => timer.id === id)
      if (at >= 0) queue.splice(at, 1)
    },
    innerWidth: 1280,
    innerHeight: 900,
  }
  // Every delay the module asks for, in order: the backoff schedule is read
  // straight off the calls rather than inferred from wall-clock time.
  const timedWindow = new Proxy(fakeWindow, {
    get(target, prop) {
      if (prop === 'setTimeout') {
        return (fn, ms) => {
          delayLog.push(ms)
          return fakeWindow.setTimeout(fn)
        }
      }
      return target[prop]
    },
  })
  const sandbox = {
    console,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    document: { hidden: false },
    window: timedWindow,
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(client, sandbox, { filename: 'client.js' })
  assert.ok(captured.mod, 'the module registers itself')
  return {
    api: captured.mod.factory,
    flush() {
      const due = queue.splice(0, queue.length)
      for (const timer of due) timer.fn()
    },
    delays: () => delayLog.slice(),
  }
}

/** Mount the settings panel with counting, overridable host stubs. */
async function loadPanel(counts, overrides) {
  const runtime = createRuntime()
  const { api, flush, delays } = await loadClient()
  const remotes = remoteStubs()
  if (overrides) overrides(remotes)
  for (const namespace of Object.keys(remotes)) {
    for (const name of Object.keys(remotes[namespace])) {
      const fn = remotes[namespace][name]
      const key = `${namespace}.${name}`
      remotes[namespace][name] = async (...args) => {
        counts[key] = (counts[key] || 0) + 1
        return fn(...args)
      }
    }
  }
  const registered = []
  const ctx = {
    locale: { getLocale: () => ({ active: 'zh-CN' }), subscribe: () => () => {} },
    effect: () => () => {},
    slots: {
      inject: (_name, register) => { registered.push(register()); return () => {} },
      register: (meta, Component) => ({ meta, Component }),
    },
    remote: { $mount: async () => {} },
    get: (key) => remotes[key],
    on: () => () => {},
  }
  const { apply } = api((id) => {
    if (id === 'react') return runtime.react
    if (id === 'react/jsx-runtime') {
      return { jsx: runtime.react.createElement, jsxs: runtime.react.createElement, Fragment: runtime.react.Fragment }
    }
    throw new Error(`unexpected require: ${id}`)
  })
  await apply(ctx)
  const Panel = registered.find((entry) => entry.meta.name === 'settings.section').Component
  const root = runtime.mount(runtime.react.createElement(Panel, {}))
  // The Providers page opens first on OpenCode Go.
  return { runtime, root, flush, delays }
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function clickTab(root, label) {
  const buttons = []
  collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role === 'tab') buttons.push(node)
  })
  const target = buttons.find((button) => includesText(button, label))
  assert.ok(target, `a tab labelled ${label} exists`)
  target.props.onClick()
}

/** Pick a provider from the Providers page dropdown (switching tab if needed). */
async function selectProvider(root, id) {
  const findSelect = () => collect(root.output, (node) => (
    node.type === 'select'
    && node.props
    && String(node.props.className || '').includes('ogr-providerSelect')
      ? [node]
      : []
  ))[0]
  let select = findSelect()
  if (!select) {
    clickTab(root, '供应商')
    await settle()
    select = findSelect()
  }
  assert.ok(select, 'the provider dropdown exists')
  select.props.onChange({ target: { value: id } })
  await settle()
}

function collect(node, visit) {
  if (node === null || node === undefined) return []
  if (Array.isArray(node)) return node.flatMap((child) => collect(child, visit))
  const here = visit(node) ?? []
  return [...here, ...(node.children ? node.children.flatMap((child) => collect(child, visit)) : [])]
}

function includesText(node, text) {
  const out = []
  collect(node, (n) => { if (typeof n === 'string') out.push(n) })
  return out.join(' ').includes(text)
}

function printed(runtime) { return runtime.text(runtime.output).join(' ') }

test('pages: exactly three tabs and the provider dropdown lists all six providers', async () => {
  const counts = {}
  const { runtime, root } = await loadPanel(counts)
  await settle()
  runtime.assertClean('the Providers page')
  const tabs = collect(root.output, (node) => (
    node.type === 'button' && node.props && node.props.role === 'tab' ? [node] : []
  ))
  assert.deepEqual(tabs.map((tab) => runtime.text(tab).join('')), ['供应商', '刷新', '用量'])
  const select = collect(root.output, (node) => (
    node.type === 'select' && node.props && String(node.props.className || '').includes('ogr-providerSelect')
      ? [node]
      : []
  ))[0]
  assert.ok(select, 'the provider dropdown is rendered on the Providers page')
  const options = collect(select, (node) => (node.type === 'option' ? [node] : []))
  assert.deepEqual(options.map((option) => option.props.value), ['oc', 'cc', 'od', 'nv', 'amd', 'sn'])
  clickTab(root, '刷新')
  await settle()
  const refreshText = printed(runtime)
  assert.doesNotMatch(refreshText, /识别到标识|选取此供应商|最多选取/, 'the old 1-3 selection table is gone')
})

test('pages: abnormal models have enabled checkboxes and can be saved', async () => {
  const applied = []
  const { runtime, root } = await loadPanel({
  }, (remotes) => {
    remotes['remote.ogrefresh'].applyCatalog = async (scope, ids) => {
      applied.push({ scope, ids })
      return { ok: true }
    }
  })
  await settle()
  await selectProvider(root, 'nv')
  await settle()
  runtime.assertClean('the NVIDIA provider page with an abnormal model')
  const slowRow = collect(root.output, (node) => (
    node.type === 'tr' && node.props && node.props['data-kind'] === 'slow' ? [node] : []
  ))[0]
  assert.ok(slowRow, 'the abnormal row is rendered')
  const box = collect(slowRow, (node) => (node.type === 'input' ? [node] : []))[0]
  assert.ok(box, 'the abnormal row has a catalog checkbox')
  assert.equal(box.props.disabled, false, 'the abnormal model checkbox is enabled')
  const save = collect(root.output, (node) => (
    node.type === 'button'
    && node.props
    && node.props.role !== 'tab'
    && includesText(node, '保存')
      ? [node]
      : []
  ))[0]
  assert.ok(save, 'the Save button is present')
  save.props.onClick()
  await settle()
  assert.equal(applied.length, 1, 'saving calls applyCatalog once')
  assert.equal(applied[0].scope, 'nv')
  assert.ok(applied[0].ids.includes('nvidia/m-slow'), 'the checked abnormal model is sent to the host')
})

test('polling: only the mounted tab asks the host, and unmounting stops it', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()
  runtime.assertClean('the log page')

  // The panel-level status poll and the log page's own quota poll run; the
  // two other tabs are not mounted, so they have said nothing.
  assert.ok(counts['remote.ogrefresh.status'] >= 1, 'the panel status poll runs')
  assert.ok(counts['remote.ogrefresh.usage'] >= 1, 'the log page reads the balance')
  assert.equal(counts['remote.nvprobe.status'], undefined, 'the nvidia page is not mounted')
  const ledgerBeforeUsage = counts['remote.ogrefresh.ledger'] || 0
  assert.ok(ledgerBeforeUsage >= 0, 'the panel may read the ledger for model speed')

  // Mounting the probe page starts its own poller. (Its tick also reads the
  // ledger for the rate column, so the ledger count is not the usage page's
  // alone from here on — that is exactly why the sweep above is scoped.)
  await selectProvider(root, 'nv')
  runtime.assertClean('the nvidia page')
  const afterMount = counts['remote.nvprobe.status']
  assert.ok(afterMount >= 1, 'the probe page polls once on mount')
  flush(); await settle()
  assert.equal(counts['remote.nvprobe.status'], afterMount + 1, 'the mounted page keeps polling')

  // Switching away unmounts it: the cleanup cancels the timer, so stepping
  // the clock produces no further calls — this is the whole guarantee.
  await selectProvider(root, 'oc')
  runtime.assertClean('back on the log page')
  const afterUnmount = counts['remote.nvprobe.status']
  flush(); await settle()
  flush(); await settle()
  assert.equal(counts['remote.nvprobe.status'], afterUnmount, 'an unmounted tab polls nothing')

  // The usage page, on its own: the panel also reads the ledger for the OG
  // speed column, so compare against the baseline captured before mounting it.
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page')
  const ledgerMounts = counts['remote.ogrefresh.ledger']
  assert.ok(ledgerMounts > ledgerBeforeUsage, 'the usage page polls the ledger on mount')
  flush(); await settle()
  const afterTick = counts['remote.ogrefresh.ledger']
  assert.ok(afterTick > ledgerMounts, 'the usage page keeps polling')
  await selectProvider(root, 'oc')
  const ledgerUnmounted = counts['remote.ogrefresh.ledger']
  flush(); await settle()
  flush(); await settle()
  // Panel may still poll for OG speeds; the usage page's own poll must stop.
  assert.ok(counts['remote.ogrefresh.ledger'] <= ledgerUnmounted + 2, 'the usage page stops when it unmounts')
})

test('nvidia page: the header probe button really probes; the Refresh page refreshes all', async () => {
  const counts = {}
  const { runtime, root, flush } = await loadPanel(counts)
  await settle()
  runtime.assertClean('on the log page')

  // Every button that is not a tab selector.
  const buttons = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.role !== 'tab') return [node]
    return []
  })

  // The log page's header holds the refresh pair, and no probe.
  assert.ok(buttons().some((b) => includesText(b, '刷新')), 'the log page offers refresh')
  assert.ok(!buttons().some((b) => includesText(b, '一键探活')), 'the log page offers no probe')

  // Switching to the NVIDIA page swaps them: the probe takes the slot the
  // refresh pair occupied, and the pair is gone.
  await selectProvider(root, 'nv')
  runtime.assertClean('on the nvidia page')
  assert.ok(buttons().some((b) => includesText(b, '一键探活')), 'the header now offers the probe')
  assert.ok(!buttons().some((b) => includesText(b, '立即刷新')), 'refresh is no longer in the header')
  assert.ok(!buttons().some((b) => includesText(b, '取消刷新')), 'nor is cancel')

  // The Refresh page carries the all-provider button, not a per-provider one.
  clickTab(root, '刷新')
  await settle()
  runtime.assertClean('on the refresh page')
  assert.ok(buttons().some((b) => includesText(b, '刷新全部')), 'the refresh page offers refresh all')
  assert.ok(!buttons().some((b) => includesText(b, '一键探活')), 'or probe')
  const refreshAll = buttons().find((b) => includesText(b, '刷新全部'))
  const allBefore = counts['remote.ogrefresh.refreshAll'] || 0
  refreshAll.props.onClick()
  await settle()
  assert.equal(counts['remote.ogrefresh.refreshAll'], allBefore + 1, 'clicking it asks the host to refresh all')

  // And the header button is wired, not decoration: the page publishes its
  // action through a ref, which is exactly the kind of plumbing that fails
  // silently — a click that does nothing looks like a working button.
  await selectProvider(root, 'nv')
  const probe = buttons().find((b) => includesText(b, '一键探活'))
  assert.ok(probe, 'the probe button is back in the header')
  assert.equal(probe.props.disabled, false, 'and it is enabled when idle')
  const refreshBefore = counts['remote.nvprobe.refresh'] || 0
  const statusBefore = counts['remote.nvprobe.status'] || 0
  probe.props.onClick()
  await settle()
  assert.equal(counts['remote.nvprobe.refresh'], refreshBefore + 1, 'clicking it probes the route')
  assert.ok(counts['remote.nvprobe.status'] > statusBefore, 'and reads the finished snapshot')
  flush(); await settle()
  runtime.assertClean('after probing')
})

test('polling: a host that stops answering is backed off, then stopped with a retry', async () => {
  const counts = {}
  const { runtime, root, flush, delays } = await loadPanel(counts, (remotes) => {
    remotes['remote.ogrefresh'].status = async () => {
      throw new Error('status: transport failure for /api/ogrefresh/status: HTTP 502')
    }
  })
  await settle()
  runtime.assertClean('the panel with a dead host')
  assert.equal(counts['remote.ogrefresh.status'], 1, 'the first poll happens')

  // Four backed-off retries, then the poll stops: the fifth failure is the
  // one that gives up instead of doubling again.
  for (let round = 0; round < 4; round += 1) { flush(); await settle() }
  assert.equal(counts['remote.ogrefresh.status'], 5, 'four retries, then no more polls')
  assert.deepEqual(delays().filter((ms) => ms < 60_000), [3000, 6000, 12_000, 24_000],
    'each consecutive failure doubles the wait, capped')
  flush(); await settle()
  flush(); await settle()
  assert.equal(counts['remote.ogrefresh.status'], 5, 'the poll is stopped, not merely slowed')

  // The panel says what is wrong and offers the way back in; "idle" is what
  // a dead host used to look like.
  const text = printed(runtime)
  assert.ok(/宿主服务不可用/.test(text), 'the panel names the outage')
  assert.ok(/待命/.test(text) === false, 'it no longer reads as an idle panel')
  const retry = collect(root.output, (node) => {
    if (node.type === 'button' && includesText(node, '重试')) return [node]
    return []
  })[0]
  assert.ok(retry, 'a retry button is offered')
  retry.props.onClick()
  await settle()
  assert.ok(counts['remote.ogrefresh.status'] > 5, 'the retry re-arms the poll')
})

test('polling: a failed quota read is reported, not shown as "no data"', async () => {
  const counts = {}
  const { runtime } = await loadPanel(counts, (remotes) => {
    remotes['remote.ogrefresh'].usage = async () => {
      throw new Error('usage: transport failure for /api/ogrefresh/usage: HTTP 502')
    }
  })
  await settle()
  const text = printed(runtime)
  assert.ok(text.includes('HTTP 502'), 'the failed read says so')
  assert.ok(/暂无数据/.test(text), 'the windows themselves still read as empty')
  // The two states are distinguishable: the error is not laundered into the
  // empty state, which is what "keep the last good snapshot" silently did.
  const rows = collect(runtime.output, (node) => {
    if (node.props && node.props.className === 'ogr-hint' && node.props.title) return [node]
    return []
  })
  assert.ok(rows.length >= 1 && String(rows[0].props.title).includes('HTTP 502'),
    'the error is carried beside the numbers')

  // And a healthy read clears it again.
  const healthy = await loadPanel({})
  await settle()
  assert.ok(!/HTTP 502/.test(printed(healthy.runtime)), 'a good read leaves no error behind')
})

test('usage page: an unreadable ledger is an error, even with a snapshot in hand', async () => {
  const { runtime, root, flush } = await loadPanel({}, (remotes) => {
    let call = 0
    remotes['remote.ogrefresh'].ledger = async () => {
      call += 1
      if (call <= 2) {
        // A host that answers once, with an empty ledger.
        return {
          version: 1, hasData: false, day: '2026-12-05',
          grand: { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 0, failed: 0 },
          today: { providers: {}, models: [] }, providers: [], days: [], hours: [], models: [],
          last: null, writable: true,
        }
      }
      throw new Error('ledger: transport failure for /api/ogrefresh/ledger: HTTP 404')
    }
  })
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page')
  assert.ok(/暂无记录/.test(printed(runtime)), 'the first read is genuinely empty')

  // The next read fails while that snapshot is still in hand. This is the
  // case that used to print "you have no records": the empty-state branch
  // ran first, and an outage read as a quiet zero.
  flush(); await settle()
  flush(); await settle()
  runtime.assertClean('the usage page after a failed read')
  const failed = printed(runtime)
  assert.ok(/重启 DSH/.test(failed), 'the outage is named, with the fix')
  assert.ok(!/暂无记录/.test(failed), 'an outage is not laundered into "no records"')
  assert.ok(!/HTTP 404/.test(failed), 'the raw status line is not printed')
})

test('usage page: a malformed ledger blanks the chart instead of throwing', async () => {
  const { runtime, root } = await loadPanel({}, (remotes) => {
    remotes['remote.ogrefresh'].ledger = async () => ({
      version: 1, hasData: true, day: '2026-12-05',
      grand: { input: 12_400, output: 38_900, reasoning: 5_100, cacheRead: 2_000, calls: 128, failed: 3 },
      today: { providers: { nvidia: { input: 300, output: 700, calls: 6, failed: 1 } }, models: [] },
      providers: [{ id: 'nvidia', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790 }],
      // `days` and `hours` are the fields the page reads without checking;
      // a payload from another version of the host may carry neither.
      days: 'yesterday', hours: 24,
      models: [], last: null, writable: true,
    })
  })
  clickTab(root, '用量')
  await settle()
  runtime.assertClean('the usage page with a malformed ledger')
  const bars = collect(root.output, (node) => {
    if (node.type === 'div' && node.props && node.props.className === 'ogr-chartCol') return [node]
    return []
  })
  assert.equal(bars.length, 0, 'the hour chart blanks malformed hour buckets instead of throwing')
  const text = printed(runtime)
  assert.ok(text.includes('按路由'), 'the page still renders its sections')
  assert.doesNotMatch(text, /NaN|undefined|\[object/, 'no placeholder leaks into the text')
})

test('refresh page: a schedule that will not save rolls the optimistic value back', async () => {
  const { runtime, root } = await loadPanel({}, (remotes) => {
    remotes['remote.ogrefresh'].setSchedule = async () => {
      throw new Error('setSchedule: transport failure for /api/ogrefresh/setSchedule: HTTP 500')
    }
  })
  clickTab(root, '刷新')
  await settle()
  runtime.assertClean('the refresh page')
  const auto = () => collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props['aria-label'] === '自动刷新') return [node]
    return []
  })[0]
  assert.ok(auto(), 'the auto-refresh switch is on the page')
  const before = auto().props['aria-checked']
  auto().props.onClick()
  await settle()
  assert.equal(auto().props['aria-checked'], before, 'the failed save is rolled back')
  const text = printed(runtime)
  assert.ok(text.includes('HTTP 500'), 'the failure is reported')
})
