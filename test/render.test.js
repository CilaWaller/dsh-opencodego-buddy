import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Local calendar day `offset` days before today, in the ledger's day-key
 * format. The usage fixture is pinned relative to today so the chart window
 * assertions do not rot as the calendar moves past a hard-coded date.
 */
function dayKey(offset) {
  const d = new Date()
  d.setDate(d.getDate() - offset)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${mm}-${dd}`
}

/**
 * A renderer small enough to trust and complete enough to catch real bugs:
 * function components with per-instance hook storage, a re-render on every
 * state update, and effects that run once when their deps change. Its job is
 * to walk every page's render path and fail loudly if one of them throws —
 * a missing locale key or a bad reference shows up as an undefined or an
 * exception here, not as a silently empty line in the browser.
 */
function createRuntime() {
  const instances = new Map()
  let renders = 0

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
    inst.hooks[i] = { deps }
    fn()
  }

  let holder = null
  const current = () => holder

  let pending = false
  const scheduleRender = () => {
    if (pending) return
    pending = true
    // Microtask flush: several setState calls in one tick coalesce, exactly
    // as React batches them.
    queueMicrotask(() => {
      pending = false
      if (root) renderRoot()
    })
  }

  let root = null
  function renderRoot() {
    renders += 1
    if (renders > 40) throw new Error('render loop: a component keeps re-rendering')
    root.output = walk(root.element, 'root')
  }

  function walk(element, path) {
    if (element === null || element === undefined || typeof element === 'boolean') return null
    if (typeof element === 'string' || typeof element === 'number') return String(element)
    if (Array.isArray(element)) {
      return element.map((child, index) => walk(child, `${path}[${index}]`))
    }
    const { type, props, children } = element
    if (typeof type === 'function') {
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
    react: {
      createElement,
      Fragment: 'Fragment',
      useState,
      useRef,
      useEffect,
    },
    mount(element) {
      root = { element, output: null }
      renderRoot()
      return root
    },
    get renderCount() { return renders },
    /** Every string a page would actually print, for emptiness checks. */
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
      status: async () => ({
        version: '9.9.9',
        running: false,
        progress: null,
        logs: [
          { seq: 1, at: new Date().toISOString(), level: 'info', message: '开始刷新目录' },
          { seq: 2, at: new Date().toISOString(), level: 'info', message: '探活 3 个模型' },
        ],
        logSeq: 2,
        logEpoch: 1,
        lastResult: {
          at: new Date().toISOString(), ok: true, count: 3, elapsedMs: 812,
          added: ['nvidia/model-a'], removed: ['nvidia/model-b'],
        },
        // Command Code rides the same status call: one poll feeds both model
        // pages, so the mock has to carry both or the new tab renders empty.
        commandcode: {
          running: false,
          progress: null,
          route: { baseURL: 'https://api.commandcode.ai/provider/v1', apiKeyEnv: 'COMMANDCODE_API_KEY', modelCount: 2 },
          routeError: null,
          lastRun: {
            at: new Date().toISOString(), ok: true, elapsedMs: 2_200, total: 3, usable: 2,
            probed: 3, count: 2, added: ['deepseek/deepseek-v4.1-flash'], removed: [], changed: true,
          },
          counts: { total: 3, ok: 2, dead: 1, slow: 0, excluded: 0, inConfig: 2 },
          models: [
            { id: 'deepseek/deepseek-v4.1-flash', kind: 'ok', ms: 880, status: 200, inConfig: true, note: '' },
            { id: 'z-ai/glm-5.3-flash', kind: 'ok', ms: 1_200, status: 200, inConfig: true, note: '' },
            { id: 'claude-sonnet-5-5', kind: 'dead', ms: 90, status: 400, inConfig: false, note: '400: /messages only' },
          ],
        },
        opendesign: {
          running: false,
          progress: null,
          route: { baseURL: 'https://amr-link.open-design.ai/v1', apiKeyEnv: 'OPENDESIGN_API_KEY', modelCount: 2 },
          routeError: null,
          lastRun: {
            at: new Date().toISOString(), elapsedMs: 1_300, total: 2, ok: 1, dead: 1, slow: 0,
            count: 1, added: ['deepseek-v4.1-flash'], removed: [], changed: true,
          },
          counts: { total: 2, ok: 1, dead: 1, slow: 0, inConfig: 1 },
          models: [
            { id: 'deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', kind: 'ok', ms: 420, status: 200, inConfig: true, note: '' },
            { id: 'od-dead', name: 'OD Dead', kind: 'dead', ms: 85, status: 403, inConfig: false, note: '403: not available' },
          ],
        },
        schedule: {
          enabled: true, mode: 'daily', weekdays: [1], time: '09:00', intervalMin: 60,
          nextFire: { kind: 'daily', at: new Date(Date.now() + 3600_000).toISOString() },
        },
        prefs: { sidebar: true },
        session: {
          hits: 4, lastAt: new Date().toISOString(), lastProvider: 'opencode-go',
          lastModel: 'gpt-5', headerName: 'x-opencode-session', lastHeader: '9f2c…（内部 ID 已隐藏）',
        },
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
        version: 1, hasData: true, day: new Date().toISOString().slice(0, 10),
        grand: { input: 12_400, output: 38_900, reasoning: 5_100, cacheRead: 2_000, calls: 128, failed: 3 },
        today: {
          providers: {
            'opencode-go': { input: 400, output: 900, calls: 9, failed: 0 },
            nvidia: { input: 300, output: 700, calls: 6, failed: 1 },
          },
          models: [
            { id: 'nvidia::m-a', provider: 'nvidia', model: 'm-a', input: 300, output: 700, calls: 6, failed: 1, tps: 52, avgTtft: 780 },
            { id: 'opencode-go::gpt-5', provider: 'opencode-go', model: 'gpt-5', input: 400, output: 900, calls: 9, failed: 0, tps: 34, avgTtft: 410 },
          ],
        },
        providers: [
          { id: 'opencode-go', calls: 96, input: 9_000, output: 30_000, reasoning: 4_000, failed: 1, tps: 34, avgTtft: 430 },
          { id: 'nvidia', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790 },
        ],
        days: [
          { day: dayKey(5), total: 900, providers: { 'opencode-go': { input: 500, output: 300, calls: 4, failed: 0 } }, models: [] },
          { day: dayKey(4), total: 4_200, providers: { nvidia: { input: 1_000, output: 3_000, calls: 7, failed: 0 } }, models: [] },
          { day: dayKey(3), total: 0, providers: {}, models: [] },
          { day: dayKey(2), total: 15_600, providers: { 'opencode-go': { input: 6_000, output: 9_000, calls: 22, failed: 1 } }, models: [] },
          { day: dayKey(1), total: 8_100, providers: { nvidia: { input: 2_400, output: 5_400, calls: 15, failed: 0 } }, models: [] },
          { day: dayKey(0), total: 2_300, providers: { 'opencode-go': { input: 700, output: 1_500, calls: 9, failed: 0 } }, models: [] },
        ],
        hours: Array.from({ length: 24 }, (_, hour) => ({
          day: dayKey(0),
          hour,
          total: hour === 10 ? 1_200 : hour === 14 ? 800 : 0,
          providers: hour === 10
            ? { nvidia: { input: 400, output: 800, calls: 5 }, 'opencode-go': { input: 0, output: 0, calls: 0 } }
            : hour === 14 ? { nvidia: { input: 200, output: 600, calls: 3 } } : {},
        })),
        models: [
          { id: 'opencode-go::gpt-5', provider: 'opencode-go', model: 'gpt-5', calls: 96, input: 9_000, output: 30_000, reasoning: 4_000, failed: 1, tps: 34, avgTtft: 430, lastAt: Date.now() },
          { id: 'nvidia::m-a', provider: 'nvidia', model: 'm-a', calls: 32, input: 3_400, output: 8_900, reasoning: 1_100, failed: 2, tps: 52, avgTtft: 790, lastAt: Date.now() },
          { id: 'nvidia::m-b', provider: 'nvidia', model: 'm-b', calls: 12, input: 900, output: 1_100, reasoning: 0, failed: 0, tps: null, avgTtft: null, lastAt: Date.now() },
        ],
        last: { at: Date.now(), provider: 'nvidia', model: 'm-a', ok: true, input: 300, output: 700, ttftMs: 780, tps: 52 },
        writable: true,
      }),
      refresh: async () => ({ started: true }),
      abort: async () => ({ aborted: false }),
      setSchedule: async (next) => next,
      clearLogs: async () => ({ ok: true }),
      refreshUsage: async () => ({}),
    },
    'remote.nvprobe': {
      status: async () => ({
        running: false,
        progress: null,
        route: { models: [] },
        routeError: null,
        lastRun: { at: new Date().toISOString(), elapsedMs: 4_200, error: null },
        counts: { total: 3, ok: 2, dead: 1, slow: 0, inConfig: 2 },
        models: [
          { id: 'nvidia/m-a', kind: 'ok', ms: 320, status: 200, inConfig: true, note: '' },
          { id: 'nvidia/m-b', kind: 'ok', ms: 1_450, status: 200, inConfig: true, note: '' },
          { id: 'nvidia/m-c', kind: 'dead', ms: 0, status: 404, inConfig: false, note: '404: no endpoint' },
        ],
      }),
      refresh: async () => ({ started: true }),
    },
  }
}

/** Load the browser module in a sandbox with just the globals it touches. */
async function loadClient() {
  const captured = {}
  const sandbox = {
    console,
    navigator: { languages: ['zh-CN'], language: 'zh-CN' },
    document: { hidden: false, head: { appendChild() {} }, querySelector: () => null },
    window: {
      __ModuleLoader__: { load: (mod) => { captured.mod = mod } },
      setTimeout: () => 0,   // never fires: no polling in a render test
      clearTimeout: () => {},
      innerWidth: 1280,
      innerHeight: 900,
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(captured.mod, 'the module registers itself')
  const { factory } = captured.mod
  return { api: factory, sandbox }
}

test('render: the three pages and every provider in the dropdown render without throwing', async () => {
  const runtime = createRuntime()
  const { api } = await loadClient()
  const remotes = remoteStubs()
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

  const section = registered.find((entry) => entry.meta.name === 'settings.section')
  assert.ok(section, 'the settings section is registered')
  const Panel = section.Component
  assert.equal(typeof Panel, 'function')

  const root = runtime.mount(runtime.react.createElement(Panel, {}))
  await settle()

  // Every provider, switched through the Providers page dropdown, with the
  // content that identifies that page checked on arrival.
  const expectedProviders = [
    // OpenCode Go is the default provider: model list, balance and refresh log.
    ['oc', ['可用', '订阅余额', '刷新日志', '滚动', '42']],
    ['cc', ['可用', '未写入', 'deepseek/deepseek-v4.1-flash']],
    ['od', ['可用', '未写入', 'deepseek-v4.1-flash']],
    ['nv', ['一键探活', '测速', '不可用']],
    ['amd', ['一键探活']],
    ['sn', ['一键探活']],
  ]
  const seen = {}
  for (const [id, fragments] of expectedProviders) {
    await selectProvider(root, id)
    seen[id] = runtime.text(root.output).join(' ')
    for (const fragment of fragments) {
      assert.ok(seen[id].includes(fragment), `the ${id} page prints "${fragment}"`)
    }
    assert.doesNotMatch(seen[id], /NaN|undefined|\[object/,
      `the ${id} page renders no placeholder`)
  }

  // The remaining two tabs. The next-fire moved from a trailing hint to a
  // first-class row; the Refresh page also carries refresh-all now.
  clickTab(root, '刷新')
  await settle()
  const refreshText = runtime.text(root.output).join(' ')
  for (const fragment of ['刷新全部', '自动刷新', '下次自动刷新']) {
    assert.ok(refreshText.includes(fragment), `the Refresh page prints "${fragment}"`)
  }
  clickTab(root, '用量')
  await settle()
  const usageText = runtime.text(root.output).join(' ')
  for (const fragment of ['按路由', '按模型', 'OpenCode Go', 'Command Code', 'OpenDesign',
    'NVIDIA', 'AMD Developer', 'SenseNova', '52', '逐小时', '时', '天', '周']) {
    assert.ok(usageText.includes(fragment), `the Usage page prints "${fragment}"`)
  }
  for (const [where, text] of [['refresh', refreshText], ['usage', usageText]]) {
    assert.doesNotMatch(text, /NaN|undefined|\[object/, `the ${where} page renders no placeholder`)
  }

  // The balance belongs to the OpenCode Go provider page only.
  assert.ok(seen.oc.includes('v9.9.9'), 'the card header shows the plugin version beside the title')
  assert.ok(seen.oc.includes('订阅余额') && !refreshText.includes('订阅余额'),
    'the balance stays on the OpenCode Go provider page')
  // The usage page counts traffic, and says it is not the subscription balance.
  assert.ok(usageText.includes('52'), 'a measured rate renders')
  assert.ok(/也非订阅余额/.test(usageText), 'the scope note is present')
  // The failure card was removed from the stat grid.
  assert.ok(!/今日失败/.test(usageText), 'no failure card on the usage page')
})

test('render: the chart switches span and draws one bar per bucket', async () => {
  const runtime = createRuntime()
  const { api } = await loadClient()
  const remotes = remoteStubs()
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
  await settle()
  clickTab(root, '用量')
  await settle()

  const bars = () => collect(root.output, (node) => {
    if (node.type === 'div' && node.props && node.props.className === 'ogr-chartCol') return [node]
    return []
  })
  const countBars = () => bars().length
  const barHeights = () => collect(root.output, (node) => {
    if (node.type === 'div' && node.props && node.props.className === 'ogr-chartFill') {
      return [node.props.style && node.props.style.height]
    }
    return []
  })

  // The default span is "hour": 24 bars, one per hour of today.
  assert.equal(countBars(), 24, 'the hour view draws 24 bars')
  assert.ok(barHeights().some((h) => h !== '0%'), 'a non-zero bar has a height')

  for (const [label, expectedCount] of [['天', 14], ['周', 8]]) {
    clickSeg(root, label)
    await settle()
    assert.equal(countBars(), expectedCount, `the ${label} view draws ${expectedCount} bars`)
  }

  // Every bar with traffic carries a hover title, so the exact number is never
  // lost to axis labels that could not fit 24 of them.
  clickSeg(root, '天')
  await settle()
  const titles = bars().map((bar) => bar.props.title).filter(Boolean)
  assert.equal(titles.length, 14, 'each day bar carries its own title')
  assert.ok(titles.some((title) => title.includes(dayKey(2))), 'the busiest day is labelled')
})

/** Click a segmented-control button by its label. */
function clickSeg(root, label) {
  const buttons = collect(root.output, (node) => {
    if (node.type === 'button' && node.props && node.props.className === 'ogr-segBtn') return [node]
    return []
  })
  const target = buttons.find((button) => includesText(button, label))
  assert.ok(target, `a segmented button labelled ${label} exists`)
  target.props.onClick()
}

/** Let the async stubs resolve and the queued re-renders flush. */
async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Find a tab button by its label and invoke its handler. */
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
  if (Array.isArray(node)) { return node.flatMap((child) => collect(child, visit)) }
  const here = visit(node) ?? []
  return [...here, ...(node.children ? node.children.flatMap((child) => collect(child, visit)) : [])]
}

function includesText(node, text) {
  const out = []
  collect(node, (n) => { if (typeof n === 'string') out.push(n) })
  return out.join(' ').includes(text)
}

test('render: the English locale renders English, including the calendar headers', async () => {
  const runtime = createRuntime()
  const { api } = await loadClient()
  const remotes = remoteStubs()
  const registered = []
  const ctx = {
    locale: { getLocale: () => ({ active: 'en-US' }), subscribe: () => () => {} },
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
  await settle()
  clickTab(root, 'Usage')
  await settle()
  const printed = runtime.text(root.output).join(' ')
  for (const fragment of ['Usage', 'By route', 'By model', 'Hour', 'Day', 'Week', 'tok/s']) {
    assert.ok(printed.includes(fragment), `the English page prints "${fragment}"`)
  }
  // The chart's axis labels come from the locale, not from a hardcoded string.
  assert.doesNotMatch(printed, /[一二三四五六七日]/, 'no Chinese label leaks into English')
})

test('render: a stale host route table degrades instead of breaking either page', async () => {
  const runtime = createRuntime()
  const { api } = await loadClient()
  const remotes = remoteStubs()
  // Exactly the shape a host that has not reloaded its Typert manifest answers
  // with: the client method is mounted, the route is not.
  remotes['remote.ogrefresh'].ledger = async () => {
    throw new Error('client api: ogrefresh/ledger failed: transport failure for /api/ogrefresh/ledger: HTTP 404')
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
  await settle()

  // The probe page must still work: its own data answers, and the speed column
  // simply reads "—" rather than turning the page into an error.
  await selectProvider(root, 'nv')
  const nvidiaText = runtime.text(root.output).join(' ')
  assert.ok(nvidiaText.includes('一键探活'), 'the probe page still renders')
  assert.ok(!/HTTP 404/.test(nvidiaText), 'no transport error on the probe page')
  assert.ok(nvidiaText.includes('测速'), 'the speed column is still there')

  // The usage page says what is wrong and what to do, not the raw status.
  clickTab(root, '用量')
  await settle()
  const usageText = runtime.text(root.output).join(' ')
  assert.ok(/完全退出并重启 DSH/.test(usageText), 'the fallback names the fix')
  assert.ok(!/HTTP 404/.test(usageText), 'the raw status line is not printed')
})

test('render: a page with no ledger data says so instead of showing zeroes', async () => {
  const runtime = createRuntime()
  const { api } = await loadClient()
  const remotes = remoteStubs()
  remotes['remote.ogrefresh'].ledger = async () => ({
    version: 1, hasData: false, day: '2026-12-05',
    grand: { input: 0, output: 0, reasoning: 0, cacheRead: 0, calls: 0, failed: 0 },
    today: { providers: {}, models: [] }, providers: [], days: [], models: [],
    last: null, writable: true,
  })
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
  await settle()
  clickTab(root, '用量')
  await settle()
  const printed = runtime.text(root.output).join(' ')
  assert.ok(/暂无记录/.test(printed), 'the empty state explains how counting starts')
  assert.doesNotMatch(printed, /NaN|undefined/, 'no placeholder leaks into the text')
})

test('render: the OpenCode Go speed column reports ledger history, not the probe', async () => {
  const runtime = createRuntime()
  const { api } = await loadClient()
  const remotes = remoteStubs()
  const baseStatus = await remoteStubs()['remote.ogrefresh'].status()
  remotes['remote.ogrefresh'].status = async () => ({
    ...baseStatus,
    routeError: null,
    counts: { total: 2, ok: 1, dead: 0, slow: 1, excluded: 0, inConfig: 2 },
    // One row with a measured decode window and one without: the ledger in
    // remoteStubs() holds `opencode-go::gpt-5` at 34 tok/s and nothing for the
    // second id, so exactly one cell must carry a number.
    models: [
      {
        id: 'gpt-5', name: 'gpt-5', inConfig: true, kind: 'ok', status: 200, note: '', ms: 320,
        at: new Date().toISOString(),
      },
      {
        id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', inConfig: true, kind: 'slow',
        status: 200, note: '首包 2.9 s', ms: 2_900, at: new Date().toISOString(),
      },
    ],
  })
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
  await settle()
  await settle()

  // Four columns, the last one being the historical rate.
  const headers = () => {
    const tables = collect(root.output, (node) => {
      if (node.type === 'table' && node.props && node.props.className === 'ogr-nvTable') return [node]
      return []
    })
    const cells = collect(tables[0], (node) => (node.type === 'th' ? [node] : []))
    return cells.map((cell) => runtime.text(cell).join(' '))
  }
  const speedCells = () => collect(root.output, (node) => {
    if (node.type === 'td' && node.props && node.props.className === 'ogr-nvNum ogr-nvRate') return [node]
    return []
  })
  const readRow = (id) => collect(root.output, (node) => {
    if (node.type === 'tr' && node.props && node.props['data-kind'] !== undefined) {
      const printed = runtime.text(node).join(' ')
      if (printed.includes(id)) return [printed]
      return []
    }
    return []
  })[0]

  assert.deepEqual(headers(), ['模型', '状态', '延迟 (ms)', '测速', ''],
    'the OpenCode Go table is the model/state/latency/speed/keep layout')
  assert.equal(speedCells().length, 2, 'every model row carries a speed cell')
  // The name column shows the short form (separators read as spaces).
  const measured = readRow('gpt 5')
  assert.match(measured || '', /\b34\b/, `the measured rate prints its number: ${measured}`)
  const noHistory = readRow('claude sonnet 4 5')
  assert.ok(noHistory && noHistory.includes('—'), `a model with no history reads as —: ${noHistory}`)
})
