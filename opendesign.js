/**
 * OpenDesign Router probe half of the model-catalog panel.
 *
 * OpenDesign Router (https://amr-link.open-design.ai/v1) speaks the OpenAI
 * Chat Completions protocol. The route is identified by its baseURL, never by
 * its key name; the classic `opendesign` key stays as a fallback for legacy
 * configs that omit baseURL.
 *
 * Unlike a "free" catalog this is a paid, plan-backed endpoint, so it is
 * exposed through the same mental model as the other routes: fetch the
 * advertised list, probe every model with one minimal chat request, write the
 * survivors back through configEditor, and keep a per-pass log.
 *
 * State lives in `~/.dsh/opendesign-buddy-state.json` (override:
 * OPENDESIGN_BUDDY_STATE), separate from every other route so a corrupt cache
 * on one route cannot take another's down.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const OD_ROUTE = 'opendesign'
export const OD_BASE = 'https://amr-link.open-design.ai/v1'
const DEFAULT_CREDENTIAL = 'OPENDESIGN_API_KEY'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'

const CONCURRENCY = 6
const TIMEOUT_MS = 25_000
const MAX_TOKENS = 8
const PROBE_GAP_MS = 80
const TOKEN_PARAMS = ['max_tokens', 'max_completion_tokens']
const PARAM_REJECTION_RE = /max_completion_tokens|max_tokens|unsupported (?:parameter|value|field)|unrecognized|unknown (?:parameter|field|argument)|invalid (?:parameter|param|field|argument)/i

const STATE_VERSION = 1
const STATE_MAX_BYTES = 1_000_000
const STATE_MAX_RESULTS = 800
const LOG_MAX = 300

function now() {
  return new Date().toISOString()
}
function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0
}
function normalizeBase(url) {
  return String(url ?? '').trim().replace(/\/+$/, '').toLowerCase()
}
function stateFile() {
  return process.env.OPENDESIGN_BUDDY_STATE
    || join(homedir(), '.dsh', 'opendesign-buddy-state.json')
}
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    if (signal) {
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    }
  })
}
function timeoutSignal(ms, extra) {
  const timeout = AbortSignal.timeout(ms)
  if (extra && typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, extra])
  return timeout
}

export function classifyStatus(status) {
  if (status === 410) return 'dead'
  if (status === 401 || status === 403) return 'auth'
  if (status === 404 || status === 400 || status === 422) return 'dead'
  if (status === 429 || status >= 500) return 'slow'
  return status >= 200 && status < 300 ? 'ok' : 'slow'
}

export function displayName(id) {
  const clean = String(id ?? '').replace(/^[^/]+\//, '')
  return clean.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || String(id ?? '')
}

export function modelsSignature(models) {
  return (Array.isArray(models) ? models : []).map((entry) => {
    if (!entry) return ''
    if (typeof entry === 'string') return entry
    return [entry.id ?? '', entry.name ?? '', Array.isArray(entry.input) ? entry.input.join('+') : '',
      entry.contextWindow ?? '', entry.maxTokens ?? '',
      entry.reasoningEfforts === undefined ? '' : JSON.stringify(entry.reasoningEfforts),
      entry.compat === undefined ? '' : JSON.stringify(entry.compat)].join('|')
  }).join('\n')
}

export function buildModels({ ids = [], existing = [], advertised = [] } = {}) {
  const byId = new Map()
  for (const entry of existing) {
    const id = typeof entry === 'string' ? entry : entry && entry.id
    if (isNonEmpty(id)) byId.set(String(id), entry)
  }
  const advById = new Map()
  for (const entry of advertised) {
    const id = typeof entry === 'string' ? entry : entry && entry.id
    if (isNonEmpty(id)) advById.set(String(id), entry)
  }
  return ids.map((id) => {
    const prev = byId.get(id)
    if (prev && typeof prev === 'object') return { ...prev, id }
    const adv = advById.get(id)
    // OpenDesign's /models advertises a human `name`; prefer it over the
    // id-derived display name (deepseek-v4.1-flash → "DeepSeek v4.1 Flash").
    const name = adv && isNonEmpty(adv.name) ? String(adv.name).slice(0, 120) : displayName(id)
    const entry = { id, name }
    if (adv && typeof adv === 'object') {
      const inputs = Array.isArray(adv.modalities?.input) ? adv.modalities.input : []
      if (inputs.some((v) => String(v).startsWith('image'))) entry.input = ['text', 'image']
    }
    return entry
  })
}

export function collectIds(advertised = [], routeIds = []) {
  const ids = []
  for (const id of advertised) if (isNonEmpty(id) && !ids.includes(String(id))) ids.push(String(id))
  for (const id of routeIds) if (isNonEmpty(id) && !ids.includes(String(id))) ids.push(String(id))
  return ids
}

export function usableIds({ results = {}, configuredIds = [], order = [] } = {}) {
  const configured = new Set(configuredIds)
  return order.filter((id) => {
    const r = results[id]
    if (!r) return false
    if (r.kind === 'ok') return true
    // A configured abnormal model stays in the catalog across refresh runs.
    return ['slow', 'soft', 'auth'].includes(r.kind) && configured.has(id)
  })
}

export function sanitizeResults(input, nowMs = Date.now()) {
  const out = {}
  if (!input || typeof input !== 'object') return out
  let kept = 0
  for (const [id, value] of Object.entries(input)) {
    if (kept >= STATE_MAX_RESULTS) break
    if (!isNonEmpty(id) || !value || typeof value !== 'object') continue
    const at = Number(value.at)
    if (!Number.isFinite(at) || at <= 0) continue
    const kind = value.kind === 'ok' || value.kind === 'dead' || value.kind === 'slow' ? value.kind : 'slow'
    if (nowMs - at > 7 * 24 * 60 * 60 * 1000) continue
    out[id] = {
      kind, status: Number(value.status) || 0,
      note: typeof value.note === 'string' ? value.note.slice(0, 200) : '',
      ms: Number(value.ms) > 0 ? Number(value.ms) : 0, at,
    }
    kept += 1
  }
  return out
}

function sanitizeExcluded(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((v) => typeof v === 'string' && isNonEmpty(v) && v.length < 300))].slice(0, 800)
}

export function methodGap(table, service) {
  return (Array.isArray(table) ? table : [])
    .filter((m) => !m || typeof service?.[m.method] !== 'function').map((m) => m?.method)
}

/**
 * Mount the OpenDesign probe service.
 *
 * @param ctx - Cordis context; needs configEditor and credentials.
 * @param options.relay - `{ fetch }` shared with the other halves.
 * @param options.version - package version, appended to the user agent.
 * @param options.log - optional (level, message) logger.
 * @param options.editRoute - configEditor.edit wrapper escaping HMR transactions.
 */
export function mountOpenDesign(ctx, { relay, version = '0.0.0', log = null, editRoute = null } = {}) {
  const editor = ctx.configEditor
  const credentials = ctx.credentials
  const userAgent = `opencodego-buddy/${version}`
  let persisted = null
  try {
    const text = readFileSync(stateFile(), 'utf8')
    if (text.length <= STATE_MAX_BYTES) {
      const parsed = JSON.parse(text)
      if (parsed && Number(parsed.v) === STATE_VERSION) persisted = parsed
    }
  } catch { /* no state yet */ }

  let results = sanitizeResults(persisted?.results, Date.now())
  let excluded = sanitizeExcluded(persisted?.excluded)
  let running = false
  let progress = null
  let lastRun = persisted?.lastRun && typeof persisted.lastRun === 'object' ? persisted.lastRun : null
  let advertisedCache = []
  let logs = []
  let logSeq = persisted?.logSeq && Number.isFinite(Number(persisted.logSeq)) ? Number(persisted.logSeq) : 0
  let runAbort = null

  function pushLog(level, message) {
    logSeq += 1
    logs.push({ seq: logSeq, at: now(), level, message: String(message) })
    if (logs.length > LOG_MAX) logs = logs.slice(-LOG_MAX)
    if (typeof log === 'function') {
      try { log(level, message) } catch { /* logging must never break a probe */ }
    }
  }

  function persist() {
    const tmp = `${stateFile()}.tmp.${process.pid}`
    try {
      mkdirSync(dirname(stateFile()), { recursive: true })
      const body = JSON.stringify({ v: STATE_VERSION, results, lastRun, excluded, logSeq })
      if (body.length > STATE_MAX_BYTES) return
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, stateFile())
    } catch {
      try { unlinkSync(tmp) } catch { /* never written */ }
    }
  }

  function findRoute() {
    if (!editor || typeof editor.configuration !== 'function') {
      throw new Error('configEditor 不可用，无法写入模型目录')
    }
    let withoutRoute = null
    for (const { entry, inherited, override } of editor.configuration()) {
      const opts = entry && entry.options
      const name = opts && (opts.name ?? opts.id)
      if (!name || !(name === PI_AI || String(name).includes('dsh-llm-pi-ai'))) continue
      const current = { ...(inherited ?? {}), ...(override ?? {}) }
      const providers = current.providers && typeof current.providers === 'object' ? current.providers : {}
      const byUrl = Object.entries(providers).find(([, value]) =>
        value && typeof value === 'object' && normalizeBase(value.baseURL) === normalizeBase(OD_BASE))
      if (byUrl) return { entry, route: byUrl[1], routeKey: byUrl[0] }
      if (providers[OD_ROUTE] && typeof providers[OD_ROUTE] === 'object') {
        return { entry, route: providers[OD_ROUTE], routeKey: OD_ROUTE }
      }
      if (!withoutRoute) withoutRoute = entry
    }
    if (withoutRoute) {
      throw new Error(`llm-pi-ai 已找到，但缺少 opendesign 路由：请把供应商的 baseURL 配置为 ${OD_BASE}（或保留 opendesign 路由名）`)
    }
    throw new Error('找不到 llm-pi-ai 插件')
  }

  function routeIds(route) {
    return (Array.isArray(route?.models) ? route.models : [])
      .map((m) => (typeof m === 'string' ? m : m && m.id)).filter(isNonEmpty).map(String)
  }
  function routeBase(route) {
    return isNonEmpty(route?.baseURL) ? String(route.baseURL).replace(/\/+$/, '') : OD_BASE
  }
  function credentialName(route) {
    return isNonEmpty(route?.apiKeyEnv) ? String(route.apiKeyEnv) : DEFAULT_CREDENTIAL
  }
  async function resolveKey(ref) {
    if (credentials && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(ref)
      const value = hit && (hit.value ?? hit)
      if (isNonEmpty(value)) return value.trim()
    }
    throw new Error(`未找到 ${ref} 凭证`)
  }

  async function attempt(key, base, id, tokenParam, signal) {
    const started = Date.now()
    try {
      const res = await relay.fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'user-agent': userAgent,
        },
        body: JSON.stringify({
          model: id,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
          [tokenParam]: MAX_TOKENS,
        }),
        signal: timeoutSignal(TIMEOUT_MS, signal),
      })
      const text = await res.text()
      if (res.ok) return { id, status: res.status, kind: 'ok', note: '', ms: Date.now() - started }
      let note = ''
      try {
        const j = JSON.parse(text)
        note = `${j?.error?.type ?? j?.title ?? ''}: ${j?.error?.message ?? j?.detail ?? ''}`.trim()
      } catch {
        note = text.replace(/\s+/g, ' ')
      }
      return { id, status: res.status, kind: classifyStatus(res.status), note: note.slice(0, 160), ms: Date.now() - started }
    } catch (error) {
      const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      return {
        id, status: 0, kind: 'slow',
        note: aborted ? `超时（>${TIMEOUT_MS / 1000}s）` : `请求失败 ${error?.message ?? error}`,
        ms: Date.now() - started,
      }
    }
  }

  async function probe(key, base, id, signal) {
    let result = await attempt(key, base, id, TOKEN_PARAMS[0], signal)
    if (result.status === 400 && PARAM_REJECTION_RE.test(result.note)) {
      for (const tokenParam of TOKEN_PARAMS.slice(1)) {
        result = await attempt(key, base, id, tokenParam, signal)
        if (result.kind === 'ok') return result
        if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
      }
      return { ...result, kind: 'slow', note: '参数不被接受' }
    }
    return result
  }

  async function writeCatalog(ids, advertised) {
    const { entry, route, routeKey } = findRoute()
    const existing = Array.isArray(route.models) ? route.models : []
    const models = buildModels({ ids, existing, advertised })
    if (models.length === 0) throw new Error('没有可用模型，拒绝清空目录')
    const oldIds = routeIds(route)
    const changed = modelsSignature(existing) !== modelsSignature(models)
    if (changed) {
      const doEdit = typeof editRoute === 'function' ? editRoute : (entry, change) => editor.edit(entry, change)
      await doEdit(entry, (current, inherited) => {
        const base = {
          ...(inherited && typeof inherited === 'object' ? inherited : {}),
          ...(current && typeof current === 'object' ? current : {}),
        }
        const providers = {
          ...(inherited && typeof inherited.providers === 'object' ? inherited.providers : {}),
          ...(base.providers && typeof base.providers === 'object' ? base.providers : {}),
        }
        const currentRoute = providers[routeKey] && typeof providers[routeKey] === 'object' ? providers[routeKey] : {}
        return { ...base, providers: { ...providers, [routeKey]: { ...currentRoute, models } } }
      })
    }
    return {
      changed, count: models.length,
      added: ids.filter((id) => !oldIds.includes(id)),
      removed: oldIds.filter((id) => !ids.includes(id)),
    }
  }

  async function run() {
    if (running) return { started: false, reason: 'running' }
    running = true
    const abortController = new AbortController()
    runAbort = abortController
    const started = Date.now()
    progress = { done: 0, total: 0 }
    const disposedRun = () => abortController.signal.aborted
    try {
      const { route } = findRoute()
      const base = routeBase(route)
      const key = await resolveKey(credentialName(route))
      const configured = routeIds(route)
      let advertised = []
      let listingError = null
      try {
        const res = await relay.fetch(`${base}/models`, {
          headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': userAgent },
          signal: timeoutSignal(45_000, abortController.signal),
        })
        if (!res.ok) throw new Error(`GET /models 返回 ${res.status}`)
        const body = await res.json()
        if (!Array.isArray(body.data)) throw new Error('/models 响应缺少 data 数组')
        advertised = body.data.filter((m) => m && isNonEmpty(m.id))
      } catch (error) {
        listingError = error?.message ?? String(error)
      }
      if (disposedRun()) return { started: false, reason: 'disposed' }
      const ids = collectIds(advertised.map((m) => String(m.id)), configured)
      pushLog('info', `拉取到 ${ids.length} 个模型${listingError ? `（列表请求失败：${listingError}）` : ''}`)
      if (ids.length === 0) {
        lastRun = { at: now(), elapsedMs: Date.now() - started, total: 0, ok: 0, dead: 0, slow: 0, count: 0, added: [], removed: [], changed: false, listingError }
        if (!disposedRun()) persist()
        return { started: true, ...lastRun }
      }
      progress = { done: 0, total: ids.length }
      const fresh = {}
      let cursor = 0
      let done = 0
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, async () => {
        for (;;) {
          if (disposedRun()) return
          const index = cursor
          cursor += 1
          if (index >= ids.length) return
          const result = await probe(key, base, ids[index], abortController.signal)
          if (disposedRun()) return
          fresh[result.id] = { ...result, at: Date.now() }
          done += 1
          progress = { done, total: ids.length }
          if (PROBE_GAP_MS > 0) await sleep(PROBE_GAP_MS, abortController.signal)
        }
      }))
      if (disposedRun()) throw new Error('刷新已取消')
      if (Object.values(fresh).some((r) => r.status === 401)) {
        throw new Error('鉴权失败（HTTP 401），请检查凭证')
      }
      results = { ...results, ...fresh }
      advertisedCache = advertised
      const keep = usableIds({ results, configuredIds: configured, order: ids })
      const kept = keep.filter((id) => !excluded.includes(id))
      if (disposedRun()) throw new Error('刷新已取消')
      const write = await writeCatalog(kept, advertised)
      lastRun = {
        at: now(), elapsedMs: Date.now() - started, total: ids.length,
        ok: Object.values(fresh).filter((r) => r.kind === 'ok').length,
        dead: Object.values(fresh).filter((r) => r.kind === 'dead').length,
        slow: Object.values(fresh).filter((r) => r.kind === 'slow').length,
        count: write.count, added: write.added, removed: write.removed, changed: write.changed, listingError,
      }
      pushLog('info', `探活完成：${lastRun.ok}/${ids.length} 可用，写入 ${write.count} 个模型`)
      if (!disposedRun()) persist()
      return { started: true, ...lastRun }
    } catch (error) {
      if (disposedRun()) return { started: false, reason: 'disposed' }
      lastRun = { at: now(), error: error?.message ? String(error.message) : String(error), elapsedMs: Date.now() - started }
      pushLog('warn', `刷新失败：${lastRun.error}`)
      persist()
      return { started: true, ...lastRun }
    } finally {
      running = false
      progress = null
      runAbort = null
    }
  }

  function dispose() {
    if (runAbort) { try { runAbort.abort() } catch { /* already settled */ } }
  }

  const service = {
    refresh() { return run() },
    abort() { dispose(); return { aborted: true } },
    async applySelection(ids) {
      const wanted = [...new Set((Array.isArray(ids) ? ids : []).filter((v) => typeof v === 'string' && isNonEmpty(v)))]
      const selectableKinds = new Set(['ok', 'slow', 'soft', 'auth'])
      const usableKnown = Object.entries(results)
        .filter(([, r]) => r && selectableKinds.has(r.kind))
        .map(([id]) => id)
      const usableSet = new Set(usableKnown)
      const selected = wanted.filter((id) => usableSet.has(id))
      if (selected.length === 0) throw new Error('没有可写入的模型：请先探活出可用模型')
      excluded = sanitizeExcluded(usableKnown.filter((id) => !selected.includes(id)))
      const write = await writeCatalog(selected, advertisedCache)
      lastRun = {
        ...(lastRun || { at: now(), elapsedMs: 0, total: 0, ok: 0, dead: 0, slow: 0 }),
        count: write.count, added: write.added, removed: write.removed, changed: write.changed,
      }
      persist()
      return { ok: true, count: write.count, excluded: excluded.length }
    },
    logsSince(cursor = 0) {
      const n = Number.isFinite(Number(cursor)) ? Math.max(0, Number(cursor)) : 0
      return { logs: logs.filter((l) => l.seq > n), logSeq }
    },
    clearLogs() { logs = []; return { ok: true } },
    // Synchronous on purpose: the host status() poll reads this snapshot
    // inline (like Command Code's), and every call here is sync already.
    status() {
      let route = null
      let routeError = null
      let configured = []
      const names = new Map()
      try {
        const found = findRoute()
        configured = routeIds(found.route)
        for (const entry of Array.isArray(found.route.models) ? found.route.models : []) {
          if (entry && typeof entry === 'object' && isNonEmpty(entry.id) && isNonEmpty(entry.name)) names.set(String(entry.id), String(entry.name))
        }
        route = { baseURL: routeBase(found.route), apiKeyEnv: credentialName(found.route), modelCount: configured.length }
      } catch (error) {
        routeError = error?.message ? String(error.message) : String(error)
      }
      const models = Object.entries(results)
        .map(([id, result]) => ({
          id, name: names.get(id) || displayName(id), vendor: '', inConfig: configured.includes(id),
          kind: result.kind, status: result.status, note: result.note, ms: result.ms, at: new Date(result.at).toISOString(),
        }))
        .sort((a, b) => Number(a.kind !== 'ok') - Number(b.kind !== 'ok') || a.ms - b.ms)
      return {
        running, progress: progress ? { ...progress } : null, models, route, routeError,
        lastRun: lastRun ? { ...lastRun } : null,
        counts: {
          total: models.length,
          ok: models.filter((m) => m.kind === 'ok').length,
          dead: models.filter((m) => m.kind === 'dead').length,
          slow: models.filter((m) => m.kind === 'slow').length,
          inConfig: configured.length,
        },
        excluded: [...excluded],
        // The log block rides the shared status poll, exactly like the
        // Command Code snapshot's `logs` / `logSeq` pair.
        logs: logs.slice(-LOG_MAX),
        logSeq,
      }
    },
  }

  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: 'odProbePanel', namespace: 'odprobe' }),
    enumerable: true,
  })
  const provide = typeof ctx.provide === 'function' ? ctx.provide.bind(ctx) : ctx.reflect.provide.bind(ctx.reflect)
  provide('odProbePanel', service)

  return { service, dispose, missing: methodGap([{ method: 'refresh' }, { method: 'status' }], service) }
}
