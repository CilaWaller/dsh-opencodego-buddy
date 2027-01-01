/**
 * Host half of the opencode-go catalog refresh panel.
 *
 * Owns one service (`ogRefreshPanel`) exposed to the browser as the
 * `ctx.remote.ogrefresh` namespace:
 *
 *   - resolve OPENCODE_GO_API_KEY through the credentials service,
 *   - GET /zen/go/v1/models for the live subscription catalog,
 *   - probe only the models that are new / due for a retry, dropping the
 *     unusable ones and carrying over models that merely hit a transient error,
 *   - write the surviving catalog into llm-pi-ai's `opencode-go` route through
 *     `configEditor` (never by rewriting cordis.patch.yml), skipping the write
 *     when the catalog did not change,
 *   - keep a rolling, sequence-numbered log that the panel reads incrementally,
 *   - count the requests that actually went through either route in a local
 *     usage ledger (see `usage-ledger.js`) for the usage page.
 *
 * Cache / negative-cache / schedule state is persisted to
 * `~/.dsh/opencodego-buddy-state.json` so a restart neither loses the
 * auto-refresh setting nor re-probes the whole catalog. The usage ledger has
 * its own file so a large sample ring can never slow a config write.
 *
 * The browser never fetches the relay directly: the key stays host-side.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { CC_ROUTE, mountCommandCode } from './commandcode.js'
import { mountOpenDesign, OD_ROUTE } from './opendesign.js'
import {
  NEG_HARD_MS,
  NEG_SOFT_MS,
  STATE_MAX_BYTES,
  STATE_MAX_USABLE_IDS,
  classifyStatus,
  fingerprintModels,
  isNonEmpty,
  markRetired,
  modelSignature,
  planCatalog,
  sanitizeAdvertised,
  sanitizeLastRun as sanitizeOgLastRun,
  sanitizeModelStates as sanitizeOgModelStates,
  sanitizeNegatives,
  toModel,
} from './catalog.js'
import { METHODS } from './methods.js'
import { mountNvidia, NV_ROUTE } from './nvidia.js'
import { mountFreeProbe } from './free-probe.js'
import {
  PROVIDER_IDS,
  PROVIDER_BY_ID,
  PROVIDERS,
  detectProviders,
} from './providers.js'
import { createUsageLedger } from './usage-ledger.js'

const SERVICE_KEY = 'ogRefreshPanel'
const NAMESPACE = 'ogrefresh'
/** The NVIDIA half's own service key and Remote namespace, in this same package. */
const NVIDIA_SERVICE_KEY = 'nvProbePanel'
const NVIDIA_NAMESPACE = 'nvprobe'
/** Free-tier probe services (nv / amd / sn) share one implementation. */
const FREE_SERVICES = {
  nv: { serviceKey: 'nvProbePanel', namespace: 'nvprobe' },
  amd: { serviceKey: 'amdProbePanel', namespace: 'amdprobe' },
  sn: { serviceKey: 'snProbePanel', namespace: 'snprobe' },
}
const BASE = 'https://opencode.ai/zen/go/v1'
/** Undocumented but live quota endpoint used by the Console/CCMonitor. */
const USAGE_URL = `${BASE}/usage`
/** Host-side cache lifetime; the sidebar card polls every 60 seconds. */
const USAGE_TTL_MS = 60_000
const USAGE_RETRY_MS = 45_000
/**
 * DSH installs a process-wide undici dispatcher at launch. Against some
 * relays it intermittently fails a fresh connection with
 * `UND_ERR_CONNECT_TIMEOUT` (measured: ~2/6 attempts here), which surfaces to
 * the panel as the bare text "fetch failed". A short retry with backoff turns
 * that into a transparent success; the last error is still reported verbatim
 * if every attempt fails, so a genuine outage remains visible.
 */
const USAGE_ATTEMPTS = 3
const USAGE_ATTEMPT_TIMEOUT_MS = 12_000
const USAGE_RETRY_DELAY_MS = 400
const ROUTE = 'opencode-go'
const PI_AI = '@deepseek-ai/dsh-llm-pi-ai'
const SESSION_HEADER = 'x-opencode-session'
/** Keep the UA in step with package.json across version bumps. */
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    // A stale default (the old hardcoded '1.7.3') makes relay logs blame the
    // wrong release for behavior they describe. "unknown" is honest and costs
    // nothing: the UA is diagnostic only.
    return 'unknown'
  }
})()
const USER_AGENT = `opencodego-buddy/${PKG_VERSION}`
/**
 * Wire protocol this endpoint speaks. llm-pi-ai resolves `api` per model from
 * its installed catalog first; the subscription lists ids that catalog does not
 * describe (brand-new releases), and such a model cannot inherit a protocol, so
 * the route has to declare one. Every probe below talks Chat Completions, so
 * that is the protocol the written catalog promises.
 */
const ROUTE_API = 'openai-completions'

/** Probe tuning: a liveness check, not a benchmark. */
const PROBE_CONCURRENCY = 6
const PROBE_TIMEOUT_MS = 15_000
/**
 * Pause each worker takes between two of its own probes, so one busy worker
 * cannot monopolize the relay. Note what this does NOT do: it is a per-worker
 * gap, so the aggregate burst is still up to PROBE_CONCURRENCY requests
 * whenever the queue is that deep — it throttles one worker, not the fleet.
 */
const PROBE_GAP_MS = 120
const PROBE_MAX_TOKENS = 8
/**
 * Relays disagree on the token-limit parameter name: current OpenAI-compatible
 * models take `max_completion_tokens`, older ones only `max_tokens`. A 400 that
 * complains about a parameter says nothing about the model itself, so the probe
 * retries with the next spelling before that status may blacklist anything.
 */
const PROBE_TOKEN_PARAMS = ['max_completion_tokens', 'max_tokens']
/** A 400 matching this is a parameter/spelling complaint, not a model verdict. */
const PARAM_REJECTION_RE = /max_completion_tokens|max_tokens|unsupported (?:parameter|value|field)|unrecognized|unknown (?:parameter|field|argument)|invalid (?:parameter|param|field|argument)/i

const LOG_MAX = 400
const UUID_CACHE_MAX = 500
/** Daily/weekly runs may start up to this many minutes late (sleep, long manual run). */
const SCHEDULE_GRACE_MIN = 5
const STATE_VERSION = 1

/** Where schedule + catalog cache survive a restart. Resolved per call so a
 *  test can retarget it via the env override after the module is loaded. */
function stateFile() {
  return process.env.OPENCODEGO_BUDDY_STATE
    || join(homedir(), '.dsh', 'opencodego-buddy-state.json')
}
/**
 * The usage ledger's own file, separate from the schedule state: it is
 * rewritten on every completed model call, and a config write must never wait
 * behind a sample ring.
 */
const USAGE_FILE = process.env.OPENCODEGO_BUDDY_USAGE_FILE
  || join(homedir(), '.dsh', 'opencodego-buddy-usage.json')

/**
 * Models known to be refused from this region. This is only a *seed* for the
 * negative cache: once the relay answers differently the cache entry is
 * replaced, so the list can go stale without breaking anything.
 */
const SEED_BLOCKED = [
  'beam-free',
  'muse-spark-1.2-contributor',
  'muse-spark-1.3-contributor',
]

export const inject = ['configEditor', 'credentials', 'std:timer']

function now() {
  return new Date().toISOString()
}

const WEEKDAY_CN = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '日' }

// Re-exported for `test/host-status-models.test.js`: the implementations moved
// to `catalog.js` when the Command Code half started sharing them, and the
// public surface of this module is what the tests pin.
export {
  classifyStatus,
  fingerprintModels,
  planCatalog,
  toModel,
  sanitizeAdvertised,
  sanitizeNegatives,
  sanitizeOgLastRun,
  sanitizeOgModelStates,
}

/**
 * A sleep the caller can cut short. A probe worker that has just been asked to
 * stop must not sit out the rest of its gap (and then fire one more request):
 * aborting the signal resolves the promise immediately, so the loop's own
 * abort check runs right away.
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
    }
  })
}

function timeoutSignal(ms, extra) {
  const timeout = AbortSignal.timeout(ms)
  if (extra && typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, extra])
  // Older runtimes have no AbortSignal.any: drop the extra signal rather than
  // making every request fail before it starts.
  return timeout
}

/**
 * IPv4-preferring transport for the OpenCode relay, scoped to this plugin.
 *
 * Why: DSH installs a process-wide undici dispatcher at launch whose Agent
 * does not enable Node's "Happy Eyeballs" (`autoSelectFamily`). `opencode.ai`
 * resolves to both A and AAAA (Cloudflare) records, so a cold connection can
 * stall on an unreachable IPv6 address until the ~10s connect timeout —
 * surfacing as `UND_ERR_CONNECT_TIMEOUT` / "Request timed out". Changing the
 * process-wide dispatcher would affect every plugin, so instead this module
 * builds its own undici Agent with `autoSelectFamily` and uses `undici.fetch`
 * for relay calls. The global dispatcher is never touched.
 *
 * Resolution: undici lives in DSH's own installation, anchored by
 * `DSH_INSTALL_DIR` (set in the Host process). When it cannot be resolved —
 * e.g. plain Node in the unit tests — this returns a fallback that uses the
 * global `fetch`, where the retry logic in loadUsage still applies.
 */
function createRelayFetch() {
  const anchor = process.env.DSH_INSTALL_DIR
  if (anchor) {
    let undici
    try {
      undici = createRequire(join(anchor, 'package.json'))('undici')
    } catch {
      // Not reachable from this anchor; fall back below.
    }
    if (undici && typeof undici.fetch === 'function' && typeof undici.Agent === 'function') {
      const agent = new undici.Agent({
        connect: { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 1000 },
      })
      return {
        fetch: (url, init) => undici.fetch(url, { ...init, dispatcher: agent }),
        close: () => {
          try {
            agent.destroy()
          } catch {
            // already closed
          }
        },
      }
    }
  }
  return { fetch: (url, init) => fetch(url, init), close: () => {} }
}

// ── subscription usage ─────────────────────────────────────────────────────
// GET /zen/go/v1/usage returns three rolling windows. The exact JSON shape is
// not documented, so the reader below accepts the known percent/resetsAt
// spellings and reports UNVERIFIED when nothing recognizable is present. All
// percentages are normalized to "used" in 0..100; the UI derives remaining.
const USAGE_WINDOWS = [
  ['rolling', '滚动', ['rolling', 'fiveHour', 'five_hour', '5h']],
  ['weekly', '每周', ['weekly', 'week']],
  ['monthly', '每月', ['monthly', 'month']],
]

export function emptyWindows() {
  return {
    rolling: { found: false, label: '滚动', usedPercent: null, remainingPercent: null, resetsAt: null },
    weekly: { found: false, label: '每周', usedPercent: null, remainingPercent: null, resetsAt: null },
    monthly: { found: false, label: '每月', usedPercent: null, remainingPercent: null, resetsAt: null },
  }
}

function firstOf(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key]
  }
  return undefined
}

export function asPercent(value) {
  // Number('') is 0; an empty field must read as "no data", not "0 used".
  if (typeof value === 'string' && value.trim() === '') return null
  const n = typeof value === 'string' ? Number(value.replace('%', '').trim()) : Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.max(0, Math.min(100, n))
}

export function asResetTime(value) {
  if (value === undefined || value === null || value === '') return null
  let ms
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    ms = Number(value)
    // Seconds vs milliseconds: a plausible current epoch is ~1.7e9 in
    // seconds and ~1.7e12 in milliseconds.
    if (ms < 1e11) ms *= 1000
  } else {
    ms = Date.parse(String(value))
  }
  if (!Number.isFinite(ms) || ms <= 0) return null
  try { return new Date(ms).toISOString() } catch { return null }
}

export function normalizeWindow(raw, label) {
  const base = { found: false, label, usedPercent: null, remainingPercent: null, resetsAt: null }
  if (raw === undefined || raw === null) return base
  if (typeof raw !== 'object') {
    const used = asPercent(raw)
    return used === null ? base
      : { found: true, label, usedPercent: used, remainingPercent: 100 - used, resetsAt: null }
  }
  let used = asPercent(firstOf(raw, ['percent', 'usedPercent', 'used_percentage', 'used_pct', 'usage']))
  const remaining = asPercent(firstOf(raw, ['remainingPercent', 'remaining_percent', 'remaining', 'left']))
  if (used === null && remaining !== null) used = 100 - remaining
  if (used === null) {
    // `ratio` is documented as a fraction (0..1); `used` is an absolute percent.
    const ratio = asPercent(firstOf(raw, ['ratio']))
    if (ratio !== null) used = ratio <= 1 ? ratio * 100 : ratio
    else {
      const absolute = asPercent(firstOf(raw, ['used']))
      if (absolute !== null) used = absolute
    }
  }
  const resetsAt = asResetTime(firstOf(raw, ['resetsAt', 'resetAt', 'resets_at', 'reset_at', 'reset', 'resetTime']))
  if (used === null && resetsAt === null) return base
  return {
    found: true,
    label,
    usedPercent: used,
    remainingPercent: used === null ? null : 100 - used,
    resetsAt,
  }
}

export function normalizeUsage(body) {
  const root = body && typeof body === 'object' ? body : {}
  const containers = [root.usage, root.data, root].filter((v) => v && typeof v === 'object')
  const windows = emptyWindows()
  let found = 0
  for (const [key, label, aliases] of USAGE_WINDOWS) {
    let raw
    for (const container of containers) {
      raw = firstOf(container, aliases)
      if (raw !== undefined) break
    }
    // Some payloads use an array of windows keyed by a `type`/`name` field.
    if (raw === undefined) {
      for (const container of containers) {
        if (!Array.isArray(container.windows)) continue
        const hit = container.windows.find((w) => w && aliases.some((a) => String(w.type ?? w.name ?? w.window ?? '').toLowerCase() === a.toLowerCase()))
        if (hit) { raw = hit; break }
      }
    }
    windows[key] = normalizeWindow(raw, label)
    if (windows[key].found) found += 1
  }
  return { state: found ? 'ok' : 'unverified', windows }
}

// ── x-opencode-session injection (from dsh-opencode-session) ─────────────
// OpenCode's relay pins requests sharing one x-opencode-session value to the
// same upstream, keeping the prompt cache warm. We inherit the original
// plugin's config from the profile patch even after that plugin is disabled.
// Default is `uuid`: equally cache-stable and it does not hand DSH's internal
// session ids to a third-party relay.
function resolveSessionConfig(editor) {
  let providers = ['open', 'opencode', 'opencode-go']
  let mode = 'uuid'
  try {
    if (editor && typeof editor.configuration === 'function') {
      for (const { entry, inherited, override } of editor.configuration()) {
        const opts = entry && entry.options
        const name = String((opts && (opts.name ?? opts.id)) ?? '')
        if (!name.includes('dsh-opencode-session') && !name.includes('opencode-go-session-header')) continue
        const cfg = { ...(inherited ?? {}), ...(override ?? {}) }
        if (Array.isArray(cfg.providers) && cfg.providers.length) providers = cfg.providers.map(String)
        mode = cfg.mode === 'session-id' ? 'session-id' : 'uuid'
        break
      }
    }
  } catch {
    // Fall back to defaults if the config editor is not available yet.
  }
  return { providers: new Set(providers), mode }
}

// ── schedule ───────────────────────────────────────────────────────────────

export function sanitizeSchedule(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const mode = ['daily', 'weekly', 'interval'].includes(raw.mode) ? raw.mode : 'daily'
  // An explicitly empty list is a legal state — the user cleared the weekday
  // picker — and must survive normalization. The old code rewrote it to [1],
  // so "clear the week" silently re-enabled Monday instead of doing what was
  // asked. Daily mode ignores the list entirely; a missing one still defaults
  // to Monday for weekly mode.
  let weekdays = [1]
  if (Array.isArray(raw.weekdays)) {
    weekdays = [...new Set(raw.weekdays.map(Number).filter((n) => n >= 1 && n <= 7))]
      .sort((a, b) => a - b)
  }
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time) ? raw.time : '09:00'
  // `Number(null)` and `Number('')` are 0 rather than NaN, so an absent or blank
  // interval would clamp to the 5-minute floor instead of the default.
  const rawInterval = raw.intervalMin
  const hasInterval = rawInterval !== null && rawInterval !== undefined && rawInterval !== ''
  const intervalMin = hasInterval && Number.isFinite(Number(rawInterval))
    ? Math.max(5, Math.min(1440, Math.round(Number(rawInterval))))
    : 60
  return {
    enabled: raw.enabled === true,
    mode,
    weekdays,
    time,
    intervalMin,
    // When true, refresh only fetches the advertised model list and skips the
    // token-consuming per-model liveness probes. Affects OG manual+auto refresh.
    listOnly: raw.listOnly === true,
  }
}

function nextFixedFire(schedule, now, firedKey = '') {
  const [hh, mm] = schedule.time.split(':').map(Number)
  for (let offset = 0; offset <= 7; offset += 1) {
    const d = new Date(now)
    d.setDate(now.getDate() + offset)
    d.setHours(hh, mm, 0, 0)
    const day = d.getDay() === 0 ? 7 : d.getDay()
    if (schedule.mode === 'weekly' && !schedule.weekdays.includes(day)) continue
    if (d.getTime() <= now.getTime()) {
      // The scheduler ticks every 30s, so the current minute still counts —
      // unless this minute already fired (then the next slot is tomorrow).
      const sameMinute = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth()
        && d.getDate() === now.getDate()
        && d.getHours() === now.getHours()
        && d.getMinutes() === now.getMinutes()
      if (!sameMinute) continue
      if (firedKey && `${d.toDateString()}|${schedule.time}` === firedKey) continue
    }
    return d
  }
  return null
}

/**
 * Structured next-trigger descriptor for the panel.
 *
 * The host deliberately formats no user-facing time text: it returns the
 * instant, and the browser renders it with its own locale (`kind` is `off` when
 * the schedule is disabled and `soon` when the trigger is within a minute, so
 * the client can use its own wording for both).
 *
 * `anchor` is when the schedule was armed (the interval grid's origin, see
 * `intervalDue`), NOT when the last refresh finished: a 90-second refresh must
 * not push the cadence back by 90 seconds.
 */
export function nextFireInfo(schedule, anchor, nowMs = Date.now(), firedKey = '') {
  if (!schedule.enabled) return { kind: 'off', at: null }
  if (schedule.mode === 'interval') {
    const interval = Math.max(1, Number(schedule.intervalMin) || 60) * 60_000
    const base = Number(anchor) > 0 ? Number(anchor) : nowMs
    let next = base + interval
    if (next <= nowMs) {
      // Keep to the grid: whole intervals from the anchor, never a re-timed
      // cadence, and at least one interval out.
      next = base + Math.max(1, Math.ceil((nowMs - base) / interval)) * interval
      // A clock rollback, or an anchor that lands exactly on this instant,
      // leaves `next` in the past: promise a future one rather than reporting
      // a past time as "soon".
      if (next <= nowMs) next = nowMs + interval
    }
    return next - nowMs < 60_000
      ? { kind: 'soon', at: new Date(next).toISOString() }
      : { kind: 'at', at: new Date(next).toISOString() }
  }
  const target = nextFixedFire(schedule, new Date(nowMs), firedKey)
  return { kind: 'at', at: target ? target.toISOString() : null }
}

/**
 * Interval-mode decision, exported so the scheduler tick and its tests share
 * exactly one reading of "is the next run due".
 *
 * Intervals run on an anchored grid, not a countdown from the last completion:
 * advancing by whole intervals keeps a slow (or cancelled) refresh from
 * drifting the whole cadence, and a gap of many intervals — a sleep, a long
 * manual run — re-anchors to now so the panel resumes on a normal cadence
 * instead of firing a burst of catch-up runs.
 *
 * @param {number} armedAt - anchor of the grid; 0 means "never armed".
 * @param {number} intervalMin - the configured cadence in minutes.
 * @param {number} [nowMs]
 * @returns {{ due: boolean, nextArmedAt: number }} store `nextArmedAt` only
 *   when `due`; otherwise the current anchor stays.
 */
export function intervalDue(armedAt, intervalMin, nowMs = Date.now()) {
  const interval = Math.max(1, Number(intervalMin) || 60) * 60_000
  const anchor = Number(armedAt) > 0 ? Number(armedAt) : nowMs
  const elapsed = nowMs - anchor
  if (elapsed < interval) return { due: false, nextArmedAt: anchor }
  if (elapsed >= interval * 10) return { due: true, nextArmedAt: nowMs }
  return { due: true, nextArmedAt: anchor + Math.floor(elapsed / interval) * interval }
}

// ── catalog planning ──────────────────────────────────────────────────────
// The route-independent half of this vocabulary lives in `catalog.js` now,
// because the Command Code probe uses exactly the same classification, trust
// window, negative cache and model-shape rules. The functions are re-exported
// above so this module's documented surface did not change.

// ── HMR-safe configuration writes ─────────────────────────────────────────
// `hmr.runExclusive` rejects a call made from *inside* its own
// AsyncLocalStorage context ("HMR transactions cannot be nested"). That is
// not only a live-transaction race: a fiber restarted by an HMR transaction
// (a config change, a dev module reload) arms `timer.interval` inside that
// context, and every later scheduled tick still carries the store — the
// auto-refresh's catalog write would then be rejected forever.
// `AsyncLocalStorage#exit` breaks the inheritance: the edit is queued behind
// whatever transaction is running instead of being misjudged as its child.

/**
 * Run `fn` outside any ambient HMR transaction when the host exposes its
 * store; otherwise run it unchanged.
 * @param {Context} ctx - plugin context; the `hmr` service is optional.
 * @param {() => Promise<unknown>} fn - the awaited call, usually an edit.
 * @returns {Promise<unknown>} `fn`'s result, with its own errors propagated.
 */
export function outsideHmr(ctx, fn) {
  const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : undefined
  const store = hmr && typeof hmr === 'object' ? hmr.executing : undefined
  if (store && typeof store.exit === 'function') return store.exit(fn)
  return fn()
}

/**
 * A `configEditor.edit` that is safe to issue from any context, including a
 * timer armed inside an HMR transaction. Shared by the opencode-go,
 * Command Code and NVIDIA catalog writes.
 * @param {Context} ctx
 * @returns {(entry: Entry, change: (current: unknown, inherited: unknown) => object) => Promise<void>}
 */
function makeRouteEdit(ctx) {
  const editor = ctx.configEditor
  if (!editor || typeof editor.edit !== 'function') {
    return async () => { throw new Error('configEditor 不可用，无法写入模型目录') }
  }
  return (entry, change) => outsideHmr(ctx, () => editor.edit(entry, change))
}

// ── persisted state ───────────────────────────────────────────────────────

function readPersistedState() {
  try {
    const text = readFileSync(stateFile(), 'utf8')
    if (text.length > STATE_MAX_BYTES) return null
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return null
    // A state file written by an incompatible release is ignored rather than
    // half-trusted: the defaults it would silently override are worse.
    if (Number(parsed.v) !== STATE_VERSION) return null
    return parsed
  } catch {
    return null
  }
}

/** The catalog-exclusion list: ids the reader unchecked, kept out of writes. */
function sanitizeExcluded(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value
    .filter((v) => typeof v === 'string' && isNonEmpty(v) && v.length < 300))]
    .slice(0, 500)
}

function pruneNegatives(input, nowMs = Date.now()) {
  return sanitizeNegatives(input, nowMs)
}

export function apply(ctx) {
  const editor = ctx.configEditor
  const credentials = ctx.credentials
  // Every catalog write (opencode-go, Command Code, NVIDIA) goes through this
  // wrapper so a transaction-armed timer can never wedge the refresh.
  const editRoute = makeRouteEdit(ctx)

  // Relay calls use this plugin's IPv4-preferring transport; dispose it with
  // the fiber so no connection pool outlives a reload.
  const relay = createRelayFetch()
  ctx.effect(() => () => relay.close())

  const persisted = readPersistedState()

  // State owned by this plugin instance. Logs are capped so a long session
  // cannot grow without bound; `seq` lets the panel fetch only the delta.
  let logs = []
  let logSeq = 0
  let logEpoch = 0
  let running = false
  /** True while the all-provider pass is running (including its CC/OD/free legs). */
  let refreshAllRunning = false
  let progress = null
  let lastResult = null
  let activeAbort = null
  let persistTimer = null
  /** Timestamp of the last failed state write, 0 when healthy. Never sticky. */
  let persistBrokenAt = 0
  let disposed = false
  /**
   * Command Code probe service, mounted below. Declared before the service
   * object because `status()`/`refresh()`/`abort()` close over it; the null
   * default covers a mount failure without making those methods throw.
   */
  let cc = null
  /** Why the Command Code half failed to mount; surfaced as its routeError. */
  let ccMountError = ''
  /** OpenDesign Router probe service (plan-backed, OpenAI-compatible). */
  let od = null
  let odMountError = ''
  /** The mounted NVIDIA panel; applyCatalog reaches its service directly. */
  let nvPanel = null
  /** All free-tier probe services, keyed by provider id. */
  const freePanels = {}

  let schedule = sanitizeSchedule(persisted?.schedule)
  // Sidebar entry toggle (like other plugins' "侧边栏入口"): when off, the
  // quota status light is not rendered in the sidebar footer at all, so it never
  // stacks with sibling footer actions. The Settings block still shows it.
  let lastFiredKey = typeof persisted?.lastFiredKey === 'string' ? persisted.lastFiredKey : ''
  let lastFiredAt = Number(persisted?.lastFiredAt) > 0 ? Number(persisted.lastFiredAt) : 0
  // Interval mode keeps two timestamps on purpose: `armedAt` is the origin of
  // the cadence grid (armed when the schedule is set or first enabled), while
  // `lastFiredAt` only records when a run last completed. Merging them made
  // the grid re-time itself after every slow run and pushed every later slot
  // back by the run's duration.
  let armedAt = Number(persisted?.armedAt) > 0 ? Number(persisted.armedAt) : 0
  let catalogCache = persisted?.catalog && typeof persisted.catalog === 'object'
      && Array.isArray(persisted.catalog.usableIds)
    ? {
        fingerprint: String(persisted.catalog.fingerprint ?? ''),
        usableIds: persisted.catalog.usableIds.filter(isNonEmpty).slice(0, STATE_MAX_USABLE_IDS),
        at: Number(persisted.catalog.at) > 0 ? Number(persisted.catalog.at) : 0,
      }
    : null
  let negatives = sanitizeNegatives(persisted?.negatives, Date.now())
  let ogModelStates = sanitizeOgModelStates(persisted?.ogModels)
  let ogLastRun = sanitizeOgLastRun(persisted?.ogLastRun)
  let lastAdvertised = sanitizeAdvertised(persisted?.advertised)
  let ogExcluded = sanitizeExcluded(persisted?.ogExcluded)

  // Seed known region-blocked ids so the first refresh does not waste probes.
  // The seed is a one-time bootstrap: re-applying it on every start would keep
  // pushing the 24h expiry forward, so a model the relay later serves could
  // never recover without a forced refresh.
  let seededAt = Number(persisted?.seededAt) > 0 ? Number(persisted.seededAt) : 0
  if (seededAt === 0) {
    const at = Date.now()
    for (const id of SEED_BLOCKED) {
      if (negatives[id] && Number(negatives[id].until) > at) continue
      negatives[id] = {
        hard: true,
        until: at + NEG_HARD_MS,
        status: 403,
        reason: '地区限制（内置名单）',
      }
    }
    seededAt = at
  }

  // Interval mode must wait a full interval after enable/restart, not fire on
  // the first tick; arm the grid now when there is no anchor yet.
  if (schedule.enabled && schedule.mode === 'interval' && armedAt === 0) {
    armedAt = Date.now()
  }

  /**
   * Write the state file through a pid-suffixed temp name.
   *
   * A fixed `.tmp` name collides when two processes touch the same state file
   * (the host and a CLI run, a reload racing the old fiber's exit); the pid
   * makes each writer's staging file private. The suffix also makes a leftover
   * file identifiable, so the catch below removes it instead of leaving a
   * growing pile of stale temporaries.
   *
   * A failed write is *recorded* (one log line, not one per attempt) but never
   * sticky: the old code latched "broken" for the rest of the session, so a
   * single transient failure silently lost every later change. Each new write
   * therefore tries again and clears the flag on success — persistence
   * recovers on its own once the cause is gone.
   */
  function persistNow() {
    const tmp = `${stateFile()}.tmp.${process.pid}`
    try {
      const dir = dirname(stateFile())
      mkdirSync(dir, { recursive: true })
      const body = JSON.stringify({
        v: STATE_VERSION,
        schedule,
        lastFiredKey,
        lastFiredAt,
        armedAt,
        seededAt,
        catalog: catalogCache,
        negatives: pruneNegatives(negatives, Date.now()),
        ogModels: ogModelStates,
        ogLastRun,
        advertised: lastAdvertised,
        ogExcluded,
      })
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, stateFile())
      persistBrokenAt = 0
    } catch (error) {
      const firstFailure = persistBrokenAt === 0
      persistBrokenAt = Date.now()
      // A tmp file the rename never consumed must not linger.
      try { unlinkSync(tmp) } catch { /* never written, or already renamed */ }
      // Log once per outage, not once per scheduled write.
      if (firstFailure) pushLog('warn', `状态持久化不可用（${stateFile()}）：${error?.message ?? error}`)
    }
  }

  function schedulePersist() {
    if (persistTimer || disposed) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      persistNow()
    }, 400)
  }

  function pushLog(level, message) {
    logSeq += 1
    logs.push({ seq: logSeq, at: now(), level, message: String(message) })
    if (logs.length > LOG_MAX) logs = logs.slice(-LOG_MAX)
  }

  async function resolveKey(ref = 'OPENCODE_GO_API_KEY') {
    if (credentials && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(ref)
      const value = hit && (hit.value ?? hit)
      if (isNonEmpty(value)) return value.trim()
    }
    throw new Error(`未找到 ${ref} 凭证`)
  }

  /** Current llm-pi-ai provider rows, from the first pi-ai configuration entry. */
  function piAiProviders() {
    if (!editor || typeof editor.configuration !== 'function') return {}
    for (const { entry, inherited, override } of editor.configuration()) {
      const opts = entry && entry.options
      const name = opts && (opts.name ?? opts.id)
      if (!name || !(name === PI_AI || String(name).includes('dsh-llm-pi-ai'))) continue
      const current = { ...(inherited ?? {}), ...(override ?? {}) }
      return current.providers && typeof current.providers === 'object' ? current.providers : {}
    }
    return {}
  }

  /** Providers detected by baseURL. Every provider is active at once now. */
  function providersSnapshot() {
    const detected = detectProviders(piAiProviders())
    return {
      detected: PROVIDERS.map((p) => {
        const hit = detected.get(p.id)
        return {
          id: p.id,
          label: p.label,
          name: p.name,
          kind: p.kind,
          base: p.base,
          ...(hit || { key: null, baseURL: p.base, apiKeyEnv: p.apiKeyEnv, modelCount: 0 }),
          configured: !!hit,
        }
      }),
    }
  }

  /** Configured model ids of one route, in their configured order. */
  function routeModelIds(route) {
    return (Array.isArray(route?.models) ? route.models : [])
      .map((m) => (typeof m === 'string' ? m : m && m.id))
      .filter(isNonEmpty)
      .map(String)
  }

  // Subscription usage snapshot, cached host-side so the sidebar card cannot
  // hammer the relay. Errors retry sooner than successful reads.
  let usageSnapshot = { state: 'idle', at: null, error: null, windows: emptyWindows() }
  let usageFetchedAt = 0
  let usageInFlight = null

  /** What the account cell can honestly show: the zen API has no account
   *  endpoint (only usage / models / chat), so this is the route's own config,
   *  read live — credential alias, endpoint, catalog size. */
  function routeInfo() {
    try {
      const { route, routeKey } = findRouteEntry()
      return {
        credential: isNonEmpty(route.apiKeyEnv) ? String(route.apiKeyEnv) : 'OPENCODE_GO_API_KEY',
        baseURL: isNonEmpty(route.baseURL) ? String(route.baseURL) : BASE,
        routeKey,
        modelCount: Array.isArray(route.models) ? route.models.length : 0,
      }
    } catch {
      return null
    }
  }

  /**
   * Plan identity: the zen API has no plan endpoint, but the console's
   * go/status does (cookie-first per CodexBar's field notes). The API key
   * may or may not be accepted there — try it once per usage cycle; any
   * refusal degrades to null and the card shows a dash.
   */
  const CONSOLE_GO_STATUS = 'https://opencode.ai/console/api/go/status'
  function findPlanName(node, depth = 0) {
    if (node === null || typeof node !== 'object' || depth > 3) return null
    for (const [key, value] of Object.entries(node)) {
      if (/^plan(Name|Id|_name|_id)?$/i.test(key) && typeof value === 'string' && value) return value
      if (/^plan$/i.test(key)) {
        if (typeof value === 'string' && value) return value
        if (value && typeof value === 'object') {
          const hit = findPlanName(value, depth + 1)
          if (hit) return hit
        }
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        const hit = findPlanName(value, depth + 1)
        if (hit) return hit
      }
    }
    return null
  }
  async function probePlanName(key) {
    try {
      const res = await relay.fetch(CONSOLE_GO_STATUS, {
        headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': USER_AGENT },
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) return null
      return findPlanName(await res.json())
    } catch {
      return null
    }
  }

  /** One usage HTTP attempt; throws on network failure so callers can retry. */
  async function fetchUsageOnce(key) {
    const res = await relay.fetch(USAGE_URL, {
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(USAGE_ATTEMPT_TIMEOUT_MS),
    })
    if (res.status === 401 || res.status === 403) {
      return {
        state: 'expired', at: now(), error: `鉴权失败（HTTP ${res.status}），请检查 OPENCODE_GO_API_KEY`,
        windows: emptyWindows(),
      }
    }
    if (!res.ok) return { state: 'error', at: now(), error: `HTTP ${res.status}`, windows: emptyWindows() }
    const text = await res.text()
    let body
    try { body = JSON.parse(text) } catch { throw new Error('响应不是有效 JSON') }
    return { ...normalizeUsage(body), at: now(), error: null }
  }

  /**
   * Fetch and normalize the subscription usage snapshot.
   *
   * Transport failures are retried a few times because the launch-time
   * dispatcher can drop an occasional fresh connection to the relay; HTTP
   * responses (including 401) are final and never retried.
   */
  async function loadUsage(force = false) {
    const ttl = usageSnapshot.state === 'ok' ? USAGE_TTL_MS : USAGE_RETRY_MS
    if (!force && usageFetchedAt && Date.now() - usageFetchedAt < ttl) return usageSnapshot
    if (usageInFlight) return usageInFlight
    usageInFlight = (async () => {
      let next
      try {
        const key = await resolveKey()
        let lastError
        for (let attempt = 0; attempt < USAGE_ATTEMPTS; attempt += 1) {
          if (attempt > 0) await sleep(USAGE_RETRY_DELAY_MS * attempt)
          try {
            next = await fetchUsageOnce(key)
            break
          } catch (error) {
            lastError = error
          }
        }
        if (!next) {
          const cause = lastError && lastError.cause
          const detail = cause && (cause.code || cause.message)
          next = {
            state: 'error', at: now(),
            error: detail && detail !== 'fetch failed'
              ? `网络请求失败：${detail}（已重试 ${USAGE_ATTEMPTS} 次）`
              : `网络请求失败：${lastError && lastError.message ? lastError.message : String(lastError)}（已重试 ${USAGE_ATTEMPTS} 次）`,
            windows: emptyWindows(),
          }
        }
      } catch (error) {
        next = {
          state: 'error', at: now(),
          error: error && error.message ? error.message : String(error),
          windows: emptyWindows(),
        }
      } finally {
        usageFetchedAt = Date.now()
        if (next && next.info === undefined) next.info = routeInfo()
        usageSnapshot = next
        usageInFlight = null
      }
      // Plan identity rides the same cycle (after the snapshot lands, so a
      // slow console probe never delays the windows); a refusal stays silent.
      if (usageSnapshot && usageSnapshot.plan === undefined) {
        let plan = null
        try { plan = await probePlanName(key) } catch { plan = null }
        usageSnapshot.plan = plan
      }
      return usageSnapshot
      return usageSnapshot
    })()
    return usageInFlight
  }

  /** URLs compare with the noise removed: case and a trailing slash. */
  function normalizeBase(url) {
    return String(url ?? '').trim().replace(/\/+$/, '').toLowerCase()
  }

  /**
   * Locate the llm-pi-ai entry and its current effective config.
   *
   * Identity is the provider URL, not the key name: any provider whose
   * baseURL is the OpenCode Go endpoint is this route whatever it is named.
   * The `opencode-go` key stays a fallback for existing configs that omit
   * baseURL or point the named route at a mirror. Nothing matching means the
   * route is not configured, and the caller says so with the URL to configure.
   */
  function findRouteEntry() {
    if (!editor || typeof editor.configuration !== 'function') {
      throw new Error('configEditor 不可用，无法写入模型目录')
    }
    // configuration() yields Loader Entry objects: identity lives on
    // entry.options.{id,name}, NOT on entry itself.
    const seen = []
    let piAiWithoutRoute = null
    for (const { entry, inherited, override } of editor.configuration()) {
      const opts = entry && entry.options
      const name = opts && (opts.name ?? opts.id)
      seen.push(name ? String(name) : '(unnamed)')
      if (!name || !(name === PI_AI || String(name).includes('dsh-llm-pi-ai'))) continue
      const current = { ...(inherited ?? {}), ...(override ?? {}) }
      const providers = current.providers && typeof current.providers === 'object' ? current.providers : {}
      // Prefer the entry that actually carries the route; another pi-ai entry
      // without it must not shadow the one that does.
      const byUrl = Object.entries(providers).find(([, value]) =>
        value && typeof value === 'object'
        && normalizeBase(value.baseURL) === normalizeBase(BASE))
      if (byUrl) return { entry, route: byUrl[1], routeKey: byUrl[0], providers }
      if (providers[ROUTE] && typeof providers[ROUTE] === 'object') {
        return { entry, route: providers[ROUTE], routeKey: ROUTE, providers }
      }
      if (!piAiWithoutRoute) piAiWithoutRoute = entry
    }
    if (piAiWithoutRoute) {
      throw new Error(`llm-pi-ai 已找到，但缺少 opencode-go 路由：请把供应商的 baseURL 配置为 ${BASE}（或保留 opencode-go 路由名）`)
    }
    throw new Error(`找不到 llm-pi-ai 插件；已扫描：${seen.slice(0, 12).join(', ')}`)
  }

  /** The model the agent currently defaults to on this route, when one is set. */
  function currentDefaultModel() {
    try {
      // Read through the owning service instead of matching config-entry names:
      // the selection may come from a volatile settings layer, not the patch.
      const svc = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
      const selected = typeof svc?.currentSelection === 'function' ? svc.currentSelection() : null
      if (!selected || String(selected.provider ?? '') !== ROUTE || !isNonEmpty(selected.model)) return null
      return String(selected.model)
    } catch {
      // A missing default-model service only costs us the warning below.
    }
    return null
  }

  /** One probe attempt with an explicit token-limit parameter name. */
  async function probeOnce(key, session, id, signal, tokenParam) {
    const started = Date.now()
    try {
      const res = await relay.fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          'x-opencode-session': session,
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify({
          model: id,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
          [tokenParam]: PROBE_MAX_TOKENS,
        }),
        signal,
      })
      const text = await res.text()
      const ms = Date.now() - started
      if (res.ok) return { id, status: res.status, kind: 'ok', note: '', ms }
      let note = ''
      try {
        const j = JSON.parse(text)
        note = `${j?.error?.type ?? ''}: ${j?.error?.message ?? ''}`.trim().slice(0, 160)
      } catch {
        note = text.replace(/\s+/g, ' ').slice(0, 120)
      }
      return { id, status: res.status, kind: classifyStatus(res.status), note, ms }
    } catch (error) {
      return { id, status: 0, kind: 'soft', note: `请求失败 ${error?.message ?? error}`, ms: Date.now() - started }
    }
  }

  /**
   * Probe one model with a minimal, relay-compatible request.
   *
   * A 400 that names a parameter (typically the `max_completion_tokens` vs
   * `max_tokens` split) is retried with the other spelling; if every spelling is
   * still rejected on parameter grounds the failure stays `soft`, because a
   * request-shape complaint is not evidence that the model is unusable.
   */
  async function probe(key, session, id, signal) {
    let result = await probeOnce(key, session, id, signal, PROBE_TOKEN_PARAMS[0])
    if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
    for (const tokenParam of PROBE_TOKEN_PARAMS.slice(1)) {
      result = await probeOnce(key, session, id, signal, tokenParam)
      if (result.kind === 'ok') return result
      if (result.status !== 400 || !PARAM_REJECTION_RE.test(result.note)) return result
    }
    return { ...result, kind: 'soft', note: `${result.note}（参数不被接受，稍后重试）` }
  }

  async function runOgRefresh(trigger, options = {}) {
    const force = options.force === true
    if (running) {
      pushLog('warn', '已有刷新任务在运行，忽略本次触发')
      return lastResult
    }
    running = true
    const abortController = new AbortController()
    activeAbort = abortController
    const started = Date.now()
    pushLog('info', `刷新开始（${trigger}${force ? '，强制全量' : ''}）`)

    try {
      const { route: configuredRoute } = findRouteEntry()
      const credential = isNonEmpty(configuredRoute.apiKeyEnv)
        ? String(configuredRoute.apiKeyEnv)
        : 'OPENCODE_GO_API_KEY'
      const configuredIds = routeModelIds(configuredRoute)
      const key = await resolveKey(credential)
      pushLog('info', `已读取 ${credential}`)

      const res = await relay.fetch(`${BASE}/models`, {
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        signal: timeoutSignal(45_000, abortController.signal),
      })
      if (!res.ok) throw new Error(`GET /models 返回 ${res.status}`)
      const body = await res.json()
      if (!Array.isArray(body.data)) throw new Error('/models 响应缺少 data 数组')
      const advertised = body.data.filter((m) => m && isNonEmpty(m.id))
      const ids = [...new Set(advertised.map((m) => String(m.id)))]
      lastAdvertised = ids.map((id) => {
        const m = advertised.find((x) => String(x.id) === id)
        return { id, name: m && isNonEmpty(m.name) ? String(m.name) : id }
      })
      pushLog('info', `订阅列表：${advertised.length} 个模型`)

      const listOnly = schedule.listOnly === true
      if (listOnly) {
        const completedAt = Date.now()
        lastResult = {
          ok: true,
          trigger,
          at: now(),
          elapsedMs: completedAt - started,
          total: advertised.length,
          count: advertised.length,
          added: [],
          removed: [],
          changed: false,
          probed: 0,
          reused: 0,
          skipped: 0,
          listOnly: true,
          models: lastAdvertised.map((m) => ({ id: m.id, name: m.name })),
        }
        ogLastRun = {
          at: lastResult.at,
          trigger,
          ok: true,
          count: advertised.length,
          added: [],
          removed: [],
          changed: false,
          listOnly: true,
          error: '',
        }
        lastFiredAt = completedAt
        schedulePersist()
        pushLog('info', `仅刷新列表完成：获取到 ${advertised.length} 个模型（未执行探活）`)
        return lastResult
      }

      const fingerprint = fingerprintModels(advertised)
      const plannedAt = Date.now()
      const plan = planCatalog({
        advertisedIds: ids,
        negatives,
        prevUsable: catalogCache?.usableIds ?? [],
        force,
        cacheAt: catalogCache?.at ?? 0,
        cacheFingerprint: catalogCache?.fingerprint ?? '',
        fingerprint,
        now: plannedAt,
      })

      for (const skipped of plan.skipped) {
        pushLog('info', `跳过 ${skipped.id}（${skipped.reason}）`)
      }
      pushLog('info', `复用 ${plan.carry.length} 个，待探活 ${plan.probe.length} 个${plan.trusted ? '（目录未变化）' : ''}`)

      // Record per-model states for this run so the model list page can render.
      const runStamp = Date.now()
      for (const id of plan.carry) {
        ogModelStates[id] = { ...(ogModelStates[id] || {}), kind: 'carried', status: 200, note: '沿用上次可用结果', ms: ogModelStates[id]?.ms || 0, at: runStamp }
      }
      for (const skipped of plan.skipped) {
        ogModelStates[skipped.id] = {
          ...(ogModelStates[skipped.id] || {}),
          kind: 'excluded',
          status: Number(skipped.status) || 0,
          note: skipped.reason || '已排除',
          ms: 0,
          at: runStamp,
        }
      }

      const queue = plan.probe
      const total = queue.length
      progress = { phase: total > 0 ? 'probing' : 'writing', done: 0, total }
      if (total > 0) {
        pushLog('info', `开始探活 ${total} 个模型（${PROBE_CONCURRENCY} 并发，${PROBE_TIMEOUT_MS / 1000}s 超时）…`)
      }

      const session = `dsh-ogrefresh-${Date.now().toString(36)}`
      const results = []
      let cursor = 0
      let done = 0
      /** A 401 is a credential fault: stop probing, store no false verdicts. */
      let authFailed = false
      const workers = Math.min(PROBE_CONCURRENCY, Math.max(1, total))
      await Promise.all(Array.from({ length: workers }, async () => {
        for (;;) {
          if (abortController.signal.aborted || authFailed) return
          const index = cursor
          cursor += 1
          if (index >= queue.length) return
          const id = queue[index]
          const r = await probe(key, session, id, timeoutSignal(PROBE_TIMEOUT_MS, abortController.signal))
          if (r.status === 401) {
            authFailed = true
            return
          }
          results.push(r)
          const probeKind = r.kind === 'ok' ? 'ok' : r.kind === 'hard' ? 'dead' : 'slow'
          ogModelStates[r.id] = { kind: probeKind, status: r.status || 0, note: r.note || '', ms: Number(r.ms) || 0, at: Date.now() }
          done += 1
          progress = { phase: 'probing', done, total }
          if (r.kind === 'ok') {
            pushLog('info', `[${done}/${total}] ✓ ${id}`)
          } else {
            const kind = r.status === 0 ? '网络异常' : `HTTP ${r.status}`
            pushLog('warn', `[${done}/${total}] ✗ ${id}（${kind}）：${r.note || '无说明'}`)
          }
          // The gap is interruptible: after an abort the worker must not sit
          // it out (and must not fire one more request afterwards).
          if (PROBE_GAP_MS > 0) await sleep(PROBE_GAP_MS, abortController.signal)
        }
      }))

      if (abortController.signal.aborted) throw new Error('刷新已取消')
      if (authFailed) {
        throw new Error('鉴权失败（HTTP 401），本次结果未写入，原有目录保持不变')
      }

      const completedAt = Date.now()
      const nextNegatives = { ...negatives }
      const usable = new Set(plan.carry)
      // Seed the route's configured ids before folding in the verdicts: a model
      // that was already in the catalog must survive a transient failure even
      // on the first run after install (no usable cache yet). A hard negative
      // still wins, so a model known to be refused is not resurrected.
      for (const id of ids) {
        if (!configuredIds.includes(id)) continue
        const neg = negatives[id]
        if (neg && neg.hard === true && Number(neg.until) > completedAt) continue
        usable.add(id)
      }
      for (const r of results) {
        if (r.kind === 'ok') {
          usable.add(r.id)
          delete nextNegatives[r.id]
          continue
        }
        if (r.kind === 'hard') {
          usable.delete(r.id)
          nextNegatives[r.id] = {
            hard: true,
            until: completedAt + NEG_HARD_MS,
            status: r.status,
            reason: r.note || `HTTP ${r.status}`,
          }
        } else if (r.kind === 'soft') {
          // Keep a carried-over model: a 429/timeout says nothing about the
          // model being gone, only that this probe could not confirm it.
          nextNegatives[r.id] = {
            hard: false,
            until: completedAt + NEG_SOFT_MS,
            status: r.status,
            reason: r.note || (r.status ? `HTTP ${r.status}` : '网络异常'),
          }
        }
      }
      const pruned = pruneNegatives(nextNegatives, completedAt)
      const usableIds = ids.filter((id) => usable.has(id)
        && !(pruned[id] && pruned[id].hard && pruned[id].until > completedAt))

      // A model the provider retired from /models must not keep the green ok
      // verdict from the day it last answered: mark every state entry that is
      // no longer advertised as excluded so the panel can say "已不在订阅列表"
      // instead of showing a dead model as usable forever.
      const advertisedSet = new Set(ids)
      const retired = markRetired(ogModelStates, ids, runStamp)
      ogModelStates = retired.states
      if (retired.retired.length > 0) {
        pushLog('info', `${retired.retired.length} 个模型已不在订阅列表，标记为排除：${retired.retired.join(', ')}`)
      }

      progress = { phase: 'writing', done: total, total }
      pushLog('info', `探活完成：可用 ${usableIds.length}，排除 ${ids.length - usableIds.length}，正在核对配置…`)

      // Reader-unchecked ids stay out of the catalog but keep their verdicts:
      // re-checking one later restores it without a re-probe.
      // The advertised filter is belt-and-braces: usableIds is built from `ids`
      // above, but a stale usableIds written by an older code path (e.g. a
      // persisted catalog while a retired id still held an ok verdict) must not
      // leak a dead model into the catalog either.
      const keptUsable = usableIds.filter((id) => advertisedSet.has(id) && !ogExcluded.includes(id))
      const write = await writeOgCatalog(keptUsable)

      catalogCache = { fingerprint, usableIds: keptUsable, at: completedAt }
      negatives = pruned

      lastFiredAt = Date.now()
      lastResult = {
        ok: true,
        trigger,
        at: now(),
        elapsedMs: Date.now() - started,
        total: advertised.length,
        count: write.count,
        added: write.added,
        removed: write.removed,
        changed: write.changed,
        probed: total,
        reused: plan.carry.length,
        skipped: plan.skipped.length,
        models: write.models.map((m) => ({ id: m.id, name: m.name })),
      }
      ogLastRun = {
        at: lastResult.at,
        elapsedMs: lastResult.elapsedMs,
        ok: true,
        error: '',
        total: advertised.length,
        usable: write.count,
        probed: total,
      }
      pushLog('info', `刷新完成：${write.count} 个模型，探活 ${total} 个，用时 ${lastResult.elapsedMs} ms`)
      // A finished run may have moved the balance: refresh the quota too.
      void loadUsage(true).catch(() => {})
      return lastResult
    } catch (error) {
      const message = abortController.signal.aborted
        ? '刷新已取消'
        : (error && error.message ? error.message : String(error))
      pushLog('error', `刷新失败：${message}`)
      lastResult = { ok: false, trigger, at: now(), error: message, elapsedMs: Date.now() - started }
      ogLastRun = {
        at: lastResult.at,
        elapsedMs: lastResult.elapsedMs,
        ok: false,
        error: message,
        total: lastAdvertised.length,
        usable: 0,
        probed: 0,
      }
      return lastResult
    } finally {
      running = false
      progress = null
      activeAbort = null
      schedulePersist()
    }
  }

  /**
   * One refresh pass.
   *
   * With a `scope` only that provider is refreshed (a provider page's own
   * button). Without a scope this is the all-provider pass: every configured
   * provider is refreshed in turn, so the Refresh page and the auto-refresh
   * schedule no longer depend on a 1-3 selection. A failure on one route is
   * named and does not stop the next route.
   */
  async function runRefresh(trigger, options = {}) {
    const scope = options.scope || ''
    if (!scope) {
      if (refreshAllRunning) {
        return {
          ok: false, trigger, at: now(), providers: [],
          failures: [{ id: 'all', error: '已有刷新任务在运行' }],
          error: '已有刷新任务在运行',
        }
      }
      refreshAllRunning = true
    }
    try {
      // The all-provider pass covers every *configured* provider. A route
      // that is not configured has nothing to refresh; a scoped pass still
      // runs so the provider page can show its route error.
      const configured = scope ? null : detectProviders(piAiProviders())
      const targets = (scope ? [scope] : PROVIDER_IDS)
        .filter((id) => PROVIDER_BY_ID.has(id) && (scope || configured.has(id)))
      const results = {}
      for (const id of targets) {
        if (disposed) break
        try {
          if (id === 'oc') results.oc = await runOgRefresh(trigger, options)
          else if (id === 'cc') results.cc = cc ? await cc.run({
            trigger,
            force: options.force === true,
            listOnly: schedule.listOnly === true,
          }) : { ok: false, error: ccMountError || 'Command Code 未挂载' }
          else if (id === 'od') results.od = od ? await od.refresh() : { ok: false, error: odMountError || 'OpenDesign 探活未挂载' }
          else {
            const panel = freePanels[id]
            results[id] = panel && typeof panel.service.refresh === 'function'
              ? await panel.service.refresh()
              : { ok: false, error: `${PROVIDER_BY_ID.get(id).name} 探活未挂载` }
          }
        } catch (error) {
          const message = error?.message ?? String(error)
          pushLog('warn', `${PROVIDER_BY_ID.get(id).name} 刷新失败：${message}`)
          results[id] = { ok: false, error: message }
        }
        if (results[id]?.error === '刷新已取消') break
      }
      const failures = Object.entries(results).filter(([, r]) => r && r.ok === false)
      const ok = targets.length > 0 && failures.length === 0
      return {
        ok,
        trigger,
        at: now(),
        providers: Object.keys(results),
        failures: failures.map(([id, r]) => ({ id, error: r.error })),
        ...(results.oc || {}),
      }
    } finally {
      if (!scope) refreshAllRunning = false
    }
  }

  /** Replace the opencode-go route's catalog with exactly `ids`. Kept entries
   *  preserve hand-tuned capacities; new ids take what /models advertised. */
  async function writeOgCatalog(keptIds) {
    const { entry, route, routeKey } = findRouteEntry()
    const existingModels = Array.isArray(route.models) ? route.models : []
    const oldIds = new Set(existingModels
      .map((m) => (typeof m === 'string' ? m : m && m.id))
      .filter(isNonEmpty))
    const newIds = new Set(keptIds)
    const added = keptIds.filter((x) => !oldIds.has(x))
    const removed = [...oldIds].filter((x) => !newIds.has(x))

    // The catalog is replaced wholesale, so a default model the probes could
    // not reach disappears from the selector. Say so before the list is gone.
    const preferred = currentDefaultModel()
    if (preferred && !newIds.has(preferred)) {
      pushLog('warn', `当前默认模型 ${preferred} 不在本次可用列表中，刷新后请到模型选择器改选`)
    }

    const byId = new Map(lastAdvertised.map((m) => [String(m.id), m]))
    const existingById = new Map()
    for (const item of existingModels) {
      const id = typeof item === 'string' ? item : item && item.id
      if (isNonEmpty(id)) existingById.set(String(id), item)
    }
      const models = keptIds
        .map((id) => {
          const prev = existingById.get(id)
          // An entry that is already configured is the only trustworthy source
          // of hand-tuned capacities and compat flags; rebuilding it from
          // `/models` silently dropped them (the README promised otherwise).
          // The display name is not a capacity, though: it follows the latest
          // /models record, so a version bump inside the name (e.g. "… 1017" →
          // "… 1214") propagates instead of freezing at the first write.
          if (prev && typeof prev === 'object') {
            const adv = byId.get(id)
            const name = adv && isNonEmpty(adv.name) ? String(adv.name) : prev.name
            return name === prev.name ? { ...prev, id } : { ...prev, id, name }
          }
          return toModel(byId.get(id))
        })
        .filter((m) => isNonEmpty(m.id))
      // A kept id with neither a config entry nor an advertised record maps to
      // an empty id and is dropped above; say so instead of shrinking silently.
      const dropped = keptIds.filter((id) => !existingById.has(id) && !byId.has(id))
      if (dropped.length > 0) {
        pushLog('warn', `以下模型不在最新订阅列表且无配置记录，已跳过写入：${dropped.join(', ')}`)
      }
      if (models.length === 0) throw new Error('没有可用模型，拒绝写入空目录')

    // The route is a subscription gateway, not an installed pi-ai provider:
    // ids the catalog has never seen cannot inherit its protocol or endpoint,
    // so the route declares both once. An existing value wins, so a manual
    // choice in cordis.patch.yml survives a refresh.
    const api = isNonEmpty(route.api) ? route.api : ROUTE_API
    const baseURL = isNonEmpty(route.baseURL) ? route.baseURL : BASE
    const changed = !isNonEmpty(route.api)
      || !isNonEmpty(route.baseURL)
      || modelSignature(existingModels) !== modelSignature(models)

    if (changed) {
      // `current` is the row's raw config while `inherited` is what other
      // layers compose in; the write replaces the row's whole config, so the
      // two must be merged or a route that lives in an inherited layer would
      // take the rest of that layer's providers with it. The edit runs
      // outside any ambient HMR transaction (see `outsideHmr`): a schedule
      // tick whose timer was armed inside one would otherwise be rejected
      // as a nested transaction forever.
      await editRoute(entry, (current, inherited) => {
        const base = {
          ...(inherited && typeof inherited === 'object' ? inherited : {}),
          ...(current && typeof current === 'object' ? current : {}),
        }
        const mergedProviders = {
          ...(inherited && typeof inherited.providers === 'object' ? inherited.providers : {}),
          ...(base.providers && typeof base.providers === 'object' ? base.providers : {}),
        }
        const currentRoute = mergedProviders[routeKey] && typeof mergedProviders[routeKey] === 'object'
          ? mergedProviders[routeKey]
          : {}
        return {
          ...base,
          providers: {
            ...mergedProviders,
            [routeKey]: { ...currentRoute, api, baseURL, models },
          },
        }
      })
      pushLog('info', `已写入 ${models.length} 个模型到 opencode-go 路由（api=${api}，baseURL=${baseURL}，经 configEditor）`)
    } else {
      pushLog('info', `目录无变化（${models.length} 个模型），跳过配置写入`)
    }
    return { count: models.length, added, removed, changed, models }
  }

  /** Remember an entry in an insertion-ordered Map, evicting the oldest. */
  function remember(map, key, value, cap) {
    map.set(key, value)
    while (map.size > cap) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  // ── x-opencode-session injection ────────────────────────────────────────
  // Declared before the service object: status() reports these bindings, and a
  // reader that runs early must never hit their temporal dead zone.
  const sessionCfg = resolveSessionConfig(editor)
  const uuidBySession = new Map()
  const sessionStats = {
    hits: 0, lastAt: null, lastProvider: null, lastModel: null, lastHeader: null,
  }

  /**
   * What the panel is allowed to show for the injected header value.
   *
   * In `uuid` mode the value is a random UUID minted by this plugin — it is not
   * a DSH identifier, so showing it in full is safe and useful (the user can
   * confirm relay cache affinity). In `session-id` mode the value IS DSH's
   * internal session id, which must never be sent back to the browser; show a
   * truncated, clearly-marked form instead.
   */
  function displayHeader(value) {
    if (!value) return ''
    if (sessionCfg.mode !== 'uuid') return `${String(value).slice(0, 8)}…（内部 ID 已隐藏）`
    return String(value)
  }

  /**
   * The header belongs to the OpenCode relay, not to every provider that shares
   * a name with the defaults. A request that exposes its baseURL must point at
   * the relay; one that does not (older pi-ai builds) keeps the provider match.
   */
  function isRelayRequest(request) {
    if (!sessionCfg.providers.has(String(request.provider ?? ''))) return false
    const baseURL = typeof request.baseURL === 'string' ? request.baseURL.trim() : ''
    if (!baseURL) return true
    return /(^|\/\/|\.)opencode\.ai(\/|$)/i.test(baseURL)
  }

  // pi-ai exposes a synchronous, request-scoped header seam. Using it avoids
  // patching globalThis.fetch and keeps the header on every retry/replay call.
  //
  // The relay now *requires* the header: a request without it is rejected with
  // HTTP 400 `MissingSessionID`. So a relay call never leaves without a value —
  // when the request carries no sessionId (title generation, a replay, or an
  // older pi-ai build), one stable value per plugin instance stands in. It buys
  // no prompt-cache locality for those calls, but it keeps them routable.
  const fallbackSession = randomUUID()

  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (!request || typeof request !== 'object') return next()
    if (!isRelayRequest(request)) return next()
    if (!headers || typeof headers.set !== 'function') return next()

    const sessionId = request.sessionId
    let value
    if (sessionId === undefined || sessionId === null) {
      value = fallbackSession
    } else if (sessionCfg.mode === 'uuid') {
      const key = String(sessionId)
      value = uuidBySession.get(key)
      if (value === undefined) {
        value = randomUUID()
        remember(uuidBySession, key, value, UUID_CACHE_MAX)
      } else {
        // Touch the entry so an active session is not evicted by new ones.
        uuidBySession.delete(key)
        uuidBySession.set(key, value)
      }
    } else {
      value = String(sessionId)
    }
    if (!value) return next()

    sessionStats.hits += 1
    sessionStats.lastAt = now()
    // `?? ''`, not `?? undefined`: String(undefined) prints "undefined" and a
    // null provider used to show the panel a literal "null" row.
    sessionStats.lastProvider = String(request.provider ?? '')
    sessionStats.lastModel = String(request.model ?? '')
    sessionStats.lastHeader = displayHeader(value)
    headers.set(SESSION_HEADER, value)
    return next()
  })

  // ── usage ledger ────────────────────────────────────────────────────────
  // The `llm/stream` waterfall wraps every streaming model call, so it is the
  // one place where both routes' real traffic is visible. Wrapping the
  // iterable costs nothing: the provider already sends a usage frame, and the
  // chunk arrivals *are* the clock. Probes never arrive here — they go out
  // over the relay's own fetch — so the ledger holds conversation traffic and
  // nothing synthetic.
  const usageLedger = createUsageLedger({ file: USAGE_FILE })
  /**
   * Route keys the usage ledger watches, identified by provider URL (not by
   * name): the stream wrapper sees every provider under its configured key,
   * so a renamed route must be discovered the same way the catalog writers
   * find it. Recomputed at most every 30s; the classic names stay watched so
   * legacy configs without baseURL keep counting.
   */
  const KNOWN_BASES = new Set(PROVIDERS.map((p) => normalizeBase(p.base)))
  let watchedCache = { at: 0, keys: new Set(PROVIDERS.map((p) => p.route)) }
  function watchedRouteKeys() {
    if (Date.now() - watchedCache.at < 30_000) return watchedCache.keys
    const keys = new Set(PROVIDERS.map((p) => p.route))
    try {
      for (const { entry, inherited, override } of editor.configuration()) {
        const opts = entry && entry.options
        const name = opts && (opts.name ?? opts.id)
        if (!name || !(name === PI_AI || String(name).includes('dsh-llm-pi-ai'))) continue
        const current = { ...(inherited ?? {}), ...(override ?? {}) }
        const providers = current.providers && typeof current.providers === 'object' ? current.providers : {}
        for (const [key, value] of Object.entries(providers)) {
          if (!value || typeof value !== 'object') continue
          const url = normalizeBase(value.baseURL)
          if (KNOWN_BASES.has(url)) {
            keys.add(key)
          }
        }
        break // the first pi-ai entry is the one the other finders use too
      }
    } catch {
      // configEditor unavailable: keep the previous set rather than watching
      // nothing — a lost usage row is the cheaper failure.
    }
    watchedCache = { at: Date.now(), keys }
    return keys
  }
  /** One-shot flag so an unrecordable response shape is reported, not spammed. */
  let unrecordableFormLogged = false

  /**
   * The usage frame of a stream chunk, if it carries one.
   *
   * `{ type: 'usage', usage }` is pi-ai's current spelling and used to be the
   * only one accepted. Both of the following are the same information arriving
   * differently, and both must count: a usage object attached to any chunk type
   * (the numbers no longer live behind a dedicated frame), and a frame whose
   * *type* merely mentions usage (pi-ai renaming 'usage' would otherwise read
   * as "a call with zero tokens").
   */
  function usageFrame(chunk) {
    if (!chunk || typeof chunk !== 'object') return null
    if (chunk.usage && typeof chunk.usage === 'object') return chunk.usage
    if (typeof chunk.type === 'string' && chunk.type.includes('usage')) return chunk.usage ?? null
    return null
  }

  ctx.on('llm/stream', (options, next) => {
    if (!options || typeof options !== 'object') return next()
    const provider = String(options.provider ?? '')
    const model = String(options.model ?? '')
    if (!watchedRouteKeys().has(provider) || !model) return next()

    const started = Date.now()
    let firstAt = 0
    let lastAt = 0
    let usage = null
    let ok = true

    let source
    try {
      source = next()
    } catch (error) {
      ok = false
      throw error
    }

    /**
     * Fold the finished call into the ledger.
     *
     * Wrapped in its own try/catch on top of the ledger's own best-effort
     * contract: this runs while a live stream is being torn down, and an
     * exception here would take the caller's stream with it — a lost row is
     * always the cheaper failure.
     */
    function recordUsage() {
      try {
        // Runs on a normal end, a thrown error, and an early `return()` from a
        // consumer that stopped the turn — tokens were spent either way.
        const endedAt = lastAt > 0 ? lastAt : Date.now()
        usageLedger.record({
          at: started,
          provider,
          model,
          ok,
          input: usage?.inputTokens ?? 0,
          output: usage?.outputTokens ?? 0,
          reasoning: usage?.reasoningTokens ?? 0,
          cacheRead: usage?.cacheReadTokens ?? 0,
          ttftMs: firstAt > 0 ? firstAt - started : undefined,
          decodeMs: firstAt > 0 && endedAt > firstAt ? endedAt - firstAt : 0,
          decodeTokens: usage?.outputTokens ?? 0,
        })
      } catch {
        // Best-effort by contract; see usage-ledger.js.
      }
    }

    if (source && typeof source[Symbol.asyncIterator] !== 'function') {
      // A sync iterator (a plain generator a provider hands back) is still
      // traffic through a watched route: record it on the same shape instead
      // of letting it pass uncounted. A string is excluded on purpose — its
      // characters are not chunks, and a plain-text body must stay exactly the
      // value the caller handed us.
      if (typeof source !== 'string' && typeof source[Symbol.iterator] === 'function') {
        return (function* recordedSync() {
          try {
            for (const chunk of source) {
              const frame = usageFrame(chunk)
              if (frame) usage = frame
              const at = Date.now()
              if (firstAt === 0) firstAt = at
              lastAt = at
              yield chunk
            }
          } catch (error) {
            ok = false
            throw error
          } finally {
            recordUsage()
          }
        })()
      }
      // Neither async nor sync iterable: nothing to observe, so nothing to
      // time. The response still passes through untouched, and the log says so
      // once — a silently missing route is a bug report nobody can file.
      if (!unrecordableFormLogged) {
        unrecordableFormLogged = true
        pushLog('warn', `llm/stream 返回了无法记账的响应形态，${provider} 的调用不计入本地账本`)
      }
      return source
    }

    return (async function* recorded() {
      try {
        for await (const chunk of source) {
          const frame = usageFrame(chunk)
          if (frame) usage = frame
          const at = Date.now()
          if (firstAt === 0) firstAt = at
          lastAt = at
          yield chunk
        }
      } catch (error) {
        ok = false
        throw error
      } finally {
        recordUsage()
      }
    })()
  })

  function buildModelList() {
    let configured = []
    let routeError = null
    try {
      const { route } = findRouteEntry()
      const arr = Array.isArray(route.models) ? route.models : []
      configured = arr.map((m) => (typeof m === 'string' ? m : m && isNonEmpty(m.id) ? m.id : '')).filter(isNonEmpty).map(String)
    } catch (error) {
      // Route may not exist yet; the list can still show advertised/known models.
      routeError = error?.message ? String(error.message) : String(error)
    }
    const configSet = new Set(configured)

    const known = []
    const seen = new Set()
    const push = (id, name) => {
      const key = String(id || '')
      if (!isNonEmpty(key) || seen.has(key)) return
      seen.add(key)
      known.push({ id: key, name: isNonEmpty(name) ? String(name) : key })
    }
    for (const m of lastAdvertised) push(m.id, m.name)
    for (const id of Object.keys(ogModelStates)) push(id, id)
    for (const id of configured) push(id, id)
    for (const id of (catalogCache?.usableIds || [])) push(id, id)

    const nowMs = Date.now()
    const models = known.map(({ id, name }) => {
      const st = ogModelStates[id]
      const neg = negatives[id]
      let kind = st?.kind || 'unknown'
      let status = st?.status || 0
      let note = st?.note || ''
      let ms = Number(st?.ms) || 0
      let at = Number(st?.at) || 0

      if (!st && neg && Number(neg.until) > nowMs) {
        kind = neg.hard ? 'excluded' : 'slow'
        status = Number(neg.status) || 0
        note = neg.reason || ''
        at = 0
      }
      if (!st && !neg && Array.isArray(catalogCache?.usableIds) && catalogCache.usableIds.includes(id)) {
        kind = 'carried'
        status = 200
        note = '在可用缓存中'
        at = Number(catalogCache?.at) || 0
      }
      return {
        id,
        name,
        inConfig: configSet.has(id),
        kind,
        status,
        note,
        ms,
        at: at ? new Date(at).toISOString() : null,
      }
    })

    const rank = { ok: 0, carried: 0, slow: 1, dead: 2, excluded: 2, unknown: 3 }
    models.sort((a, b) => (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3) || a.id.localeCompare(b.id))

    const okCount = models.filter((m) => m.kind === 'ok' || m.kind === 'carried').length
    return {
      models,
      routeError,
      counts: {
        total: models.length,
        ok: okCount,
        dead: models.filter((m) => m.kind === 'dead').length,
        slow: models.filter((m) => m.kind === 'slow').length,
        excluded: models.filter((m) => m.kind === 'excluded').length,
        inConfig: configured.length,
      },
    }
  }

  const service = {
    /** Start an opencode-go-only refresh (the log page's own button). */
    refresh(force) {
      if (running || refreshAllRunning) return { started: false, reason: 'running', at: now() }
      void runRefresh('手动', { force: force === true, scope: 'oc' })
      return { started: true, at: now() }
    },

    /** Start an all-provider refresh (the Refresh page's own button). */
    refreshAll(force) {
      const ccBusy = cc && typeof cc.status === 'function' && cc.status().running === true
      const odBusy = od && typeof od.status === 'function' && od.status().running === true
      if (running || refreshAllRunning || ccBusy || odBusy) {
        return { started: false, reason: 'running', at: now() }
      }
      void runRefresh('手动·全部', { force: force === true })
      return { started: true, at: now() }
    },

    /** Start a Command Code-only refresh (the CC page's own button). */
    ccRun(force) {
      if (!cc) return { started: false, reason: ccMountError || 'unmounted', at: now() }
      if (running || refreshAllRunning || cc.status().running) return { started: false, reason: 'running', at: now() }
      void cc.run({ trigger: '手动', force: force === true, listOnly: schedule.listOnly === true })
      return { started: true, at: now() }
    },

    /** Abort the Command Code pass only. */
    ccAbort() {
      if (!cc || typeof cc.abort !== 'function') return { aborted: false }
      return cc.abort()
    },

    /** Empty the Command Code log ring (the CC page's clear button). */
    ccClearLogs() {
      if (!cc || typeof cc.clearLogs !== 'function') return { cleared: false }
      return cc.clearLogs()
    },

    /** Start an OpenDesign Router-only refresh (the OD page's own button). */
    async odRun() {
      if (!od || typeof od.refresh !== 'function') {
        return { started: false, reason: odMountError || 'unmounted', at: now() }
      }
      if (running || refreshAllRunning) return { started: false, reason: 'running', at: now() }
      // `run()` itself refuses a second concurrent pass, so awaiting it gives
      // both the start signal and the finished summary in one call.
      return od.refresh()
    },

    /** Abort the OpenDesign pass only. */
    odAbort() {
      if (!od || typeof od.abort !== 'function') return { aborted: false }
      return od.abort()
    },

    /** Empty the OpenDesign log ring (the OD page's clear button). */
    odClearLogs() {
      if (!od || typeof od.clearLogs !== 'function') return { cleared: false }
      return od.clearLogs()
    },

    /** Rewrite a route's catalog to exactly `ids`; unchecked usable ids are
     *  remembered as excluded so probe runs keep them out. */
    async applyCatalog(scope, ids) {
      const key = String(scope ?? '')
      if (key === 'og') {
        // Only ids the provider still advertises — or that are already in the
        // route config — may be written back. A stale `ok` verdict from a
        // retired model must not resurrect it into the catalog (the provider
        // page lists known ids, so a request can legitimately contain one).
        const known = new Set(lastAdvertised.map((m) => String(m.id)))
        try {
          const { route } = findRouteEntry()
          for (const m of Array.isArray(route.models) ? route.models : []) {
            const id = typeof m === 'string' ? m : m && m.id
            if (isNonEmpty(id)) known.add(String(id))
          }
        } catch { /* route may not exist yet */ }
        const requested = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string')
        const selected = requested.filter((id) => known.has(id))
        const stale = requested.filter((id) => !known.has(id))
        if (stale.length > 0) {
          pushLog('warn', `已忽略不在当前订阅列表中的选择：${stale.join(', ')}`)
        }
        if (selected.length === 0) throw new Error('没有可写入的模型：请先探活出可用模型')
        ogExcluded = sanitizeExcluded([...known].filter((id) => !selected.includes(id)))
        const write = await writeOgCatalog(selected)
        catalogCache = {
          fingerprint: catalogCache ? catalogCache.fingerprint : '',
          usableIds: selected,
          at: catalogCache ? catalogCache.at : Date.now(),
        }
        schedulePersist()
        pushLog('info', `已按选择写入 ${write.count} 个模型（目录排除 ${ogExcluded.length} 个）`)
        return { ok: true, count: write.count, excluded: ogExcluded.length }
      }
      if (key === 'cc') {
        if (!cc) throw new Error(ccMountError || 'Command Code 未挂载')
        return cc.applySelection(ids)
      }
      if (key === 'od') {
        if (!od || typeof od.applySelection !== 'function') throw new Error(odMountError || 'OpenDesign 探活未挂载')
        return od.applySelection(ids)
      }
      if (key === 'nv') {
        const panel = freePanels.nv || nvPanel
        if (!panel || typeof panel.service.applySelection !== 'function') {
          throw new Error(`${PROVIDER_BY_ID.get('nv').name} 探活未挂载`)
        }
        return panel.service.applySelection(ids)
      }
      if (key === 'amd' || key === 'sn') {
        const panel = freePanels[key]
        if (!panel || typeof panel.service.applySelection !== 'function') {
          throw new Error(`${PROVIDER_BY_ID.get(key).name} 探活未挂载`)
        }
        return panel.service.applySelection(ids)
      }
      throw new Error(`未知路由 ${key}`)
    },

    /** Provider discovery (see methods.js). All providers are always active. */
    providers() {
      return providersSnapshot()
    },

    /** Incremental progress/log snapshot for the live log panel. */
    status(cursor = 0, epoch = 0) {
      const cursorNum = Number.isFinite(Number(cursor)) ? Math.max(0, Number(cursor)) : 0
      const epochNum = Number.isFinite(Number(epoch)) ? Number(epoch) : 0
      const sameEpoch = epochNum === logEpoch
      const list = sameEpoch ? logs.filter((entry) => entry.seq > cursorNum) : logs.slice()
      const modelList = buildModelList()
      // The Command Code pass runs after the opencode-go pass, so its own
      // `running` flag is what keeps the header button honest in that window.
      const ccSnapshot = cc && typeof cc.status === 'function' ? cc.status() : null
      const ccRunning = !!(ccSnapshot && ccSnapshot.running)
      // The OpenDesign probe is a separate service; the card header's single
      // busy light still covers every route while any refresh is running.
      const odSnapshot = od && typeof od.status === 'function' ? od.status() : null
      const odRunning = !!(odSnapshot && odSnapshot.running)
      const busy = running || refreshAllRunning || ccRunning || odRunning
      const shownProgress = progress
        ? { ...progress }
        : ccRunning && ccSnapshot.progress
          ? {
              phase: ccSnapshot.progress.phase || 'probing',
              done: Number(ccSnapshot.progress.done) || 0,
              total: Number(ccSnapshot.progress.total) || 0,
            }
          : odRunning && odSnapshot.progress
            ? {
                phase: odSnapshot.progress.phase || 'probing',
                done: Number(odSnapshot.progress.done) || 0,
                total: Number(odSnapshot.progress.total) || 0,
              }
          : null
      return {
        // The version is read from package.json once and rides every status
        // snapshot, so the settings card can show it without a second method.
        version: PKG_VERSION,
        providers: PROVIDERS.map((p) => ({
          id: p.id, label: p.label, name: p.name, kind: p.kind, base: p.base,
        })),
        running: busy,
        progress: shownProgress,
        excluded: [...ogExcluded],
        logs: list,
        logSeq,
        logEpoch,
        logReset: !sameEpoch,
        lastResult,
        lastRun: ogLastRun ? { ...ogLastRun } : null,
        models: modelList.models,
        counts: modelList.counts,
        routeError: modelList.routeError,
        // One poll source for both subscription routes: the Command Code tab
        // renders from this snapshot, so it needs no Remote namespace (and no
        // fifth poller) of its own. A failed mount still answers with a
        // snapshot whose routeError names the problem, so the tab can say so
        // instead of suggesting a refresh that cannot work.
        commandcode: ccSnapshot || (ccMountError
          ? {
              running: false,
              progress: null,
              models: [],
              counts: { total: 0, ok: 0, dead: 0, slow: 0, excluded: 0, inConfig: 0 },
              lastRun: null,
              route: null,
              routeError: ccMountError,
            }
          : null),
        opendesign: odSnapshot || (odMountError
          ? {
              running: false,
              progress: null,
              models: [],
              counts: { total: 0, ok: 0, dead: 0, slow: 0, inConfig: 0 },
              lastRun: null,
              route: null,
              routeError: odMountError,
            }
          : null),
        schedule: { ...schedule, nextFire: nextFireInfo(schedule, armedAt, Date.now(), lastFiredKey) },
        session: {
          providers: [...sessionCfg.providers],
          mode: sessionCfg.mode,
          hits: sessionStats.hits,
          lastAt: sessionStats.lastAt,
          lastProvider: sessionStats.lastProvider,
          lastModel: sessionStats.lastModel,
          headerName: SESSION_HEADER,
          lastHeader: sessionStats.lastHeader,
        },
      }
    },

    /** Cancel the running refresh, whichever route is currently passing. */
    abort() {
      let aborted = false
      if (running && activeAbort) {
        try {
          activeAbort.abort()
          aborted = true
          pushLog('warn', '收到取消请求，正在中止刷新…')
        } catch {
          // Already settled; the run's own finally block clears the state.
        }
      }
      if (cc && typeof cc.abort === 'function') {
        const result = cc.abort()
        if (result && result.aborted) aborted = true
      }
      if (od && typeof od.abort === 'function') {
        const result = od.abort()
        if (result && result.aborted) aborted = true
      }
      return { aborted, at: now() }
    },

    /** Update the auto-refresh schedule. Returns the normalized value. */
    setSchedule(next) {
      const prev = schedule
      schedule = sanitizeSchedule(next)
      const timingChanged = prev.mode !== schedule.mode
        || prev.time !== schedule.time
        || prev.intervalMin !== schedule.intervalMin
        || JSON.stringify(prev.weekdays) !== JSON.stringify(schedule.weekdays)
      const enabledNow = !prev.enabled && schedule.enabled

      if (schedule.mode === 'interval') {
        // Arm from "now" whenever the cadence changes or the switch turns on;
        // the first automatic run happens one full interval later. Arming the
        // grid (not the last completion) keeps a slow run from re-timing the
        // cadence every cycle.
        if (timingChanged || enabledNow || prev.mode !== 'interval' || armedAt === 0) {
          armedAt = Date.now()
        }
      } else if (timingChanged || enabledNow) {
        // If the target minute already passed today, do not "catch up" on a
        // schedule the user just set — the next run is tomorrow.
        const today = new Date()
        const [targetHour, targetMinute] = schedule.time.split(':').map(Number)
        const minutesNow = today.getHours() * 60 + today.getMinutes()
        const passed = minutesNow > targetHour * 60 + targetMinute
        lastFiredKey = passed ? `${today.toDateString()}|${schedule.time}` : ''
      }

      const desc = schedule.mode === 'interval'
        ? `每 ${schedule.intervalMin} 分钟`
        : `${schedule.mode === 'daily' ? '每天' : `每周 ${schedule.weekdays.length ? schedule.weekdays.map((d) => WEEKDAY_CN[d]).join('、') : '（未选择日期）'}`} ${schedule.time}`
      pushLog('info', `自动刷新设置已更新：${schedule.enabled ? '开启' : '关闭'}，${desc}`)
      schedulePersist()
      return { ...schedule, nextFire: nextFireInfo(schedule, armedAt, Date.now(), lastFiredKey) }
    },

    /** Empty the log panel (bumps the epoch so clients drop their buffer). */
    clearLogs() {
      logs = []
      logEpoch += 1
      return { ok: true }
    },

    /** Subscription quota snapshot for the sidebar card. */
    async usage() {
      return loadUsage(false)
    },

    /** Force a fresh quota fetch (bypasses the host cache). */
    async refreshUsage() {
      return loadUsage(true)
    },

    /**
     * Local usage ledger: the requests this machine sent through either route,
     * with per-model speed history. Deliberately not mixed with `usage()`,
     * which is the subscription's own three-window balance.
     */
    ledger() {
      return usageLedger.snapshot()
    },
  }

  // ── x-opencode-session injection (listener registered above) ────────────

  // Binding read by the typert gateway: service must be the receiver itself.
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: SERVICE_KEY, namespace: NAMESPACE }),
    enumerable: true,
  })

  const provide = typeof ctx.provide === 'function'
    ? ctx.provide.bind(ctx)
    : ctx.reflect.provide.bind(ctx.reflect)
  provide(SERVICE_KEY, service)

  // Guard against the method table and the service drifting apart.
  const missing = METHODS.filter((m) => typeof service[m.method] !== 'function')
  if (missing.length > 0) {
    pushLog('error', `Remote 方法未实现：${missing.map((m) => m.method).join(', ')}`)
  }

  // ── NVIDIA probe panel (second Remote namespace) ───────────────────────
  // Mounted from the same package so both routes share one settings card, one
  // install, and one transport, while keeping separate services, caches, and
  // log streams. A failed mount is reported here rather than thrown: the
  // opencode-go half must keep working when NVIDIA's route is unconfigured.
  try {
    const mounted = mountFreeProbe(ctx, {
      provider: PROVIDER_BY_ID.get('nv'),
      relay,
      version: PKG_VERSION,
      namespace: NVIDIA_NAMESPACE,
      serviceKey: NVIDIA_SERVICE_KEY,
      editRoute,
    })
    nvPanel = mounted
    freePanels.nv = mounted
    if (mounted && Array.isArray(mounted.missing) && mounted.missing.length > 0) {
      pushLog('error', `NVIDIA 探活方法未实现：${mounted.missing.join(', ')}`)
    }
    // A mounted NVIDIA half holds in-flight probes of its own: its dispose
    // must run with the same teardown as the relay pool above, or an unload
    // leaves a run that can still write the catalog and the verdict file.
    if (typeof mounted?.dispose === 'function') ctx.effect(() => () => mounted.dispose())
  } catch (error) {
    pushLog('warn', `NVIDIA 探活面板未挂载：${error?.message ?? error}`)
  }

  // ── AMD / SenseNova free-tier probe panels ───────────────────────────────
  // Same probe logic as NVIDIA, parameterized by provider descriptor; each
  // keeps its own namespace, state file, credential and catalog write target.
  for (const id of ['amd', 'sn']) {
    const descriptor = FREE_SERVICES[id]
    try {
      const mounted = mountFreeProbe(ctx, {
        provider: PROVIDER_BY_ID.get(id),
        relay,
        version: PKG_VERSION,
        namespace: descriptor.namespace,
        serviceKey: descriptor.serviceKey,
        editRoute,
      })
      freePanels[id] = mounted
      if (mounted && Array.isArray(mounted.missing) && mounted.missing.length > 0) {
        pushLog('error', `${PROVIDER_BY_ID.get(id).name} 探活方法未实现：${mounted.missing.join(', ')}`)
      }
      if (typeof mounted?.dispose === 'function') ctx.effect(() => () => mounted.dispose())
    } catch (error) {
      pushLog('warn', `${PROVIDER_BY_ID.get(id).name} 探活面板未挂载：${error?.message ?? error}`)
    }
  }

  // ── Command Code probe half (same service, no second Remote namespace) ──
  // Command Code is a second subscription route with the same maintenance
  // story as opencode-go, so it rides this card's status poll, refresh button
  // and auto-refresh schedule instead of growing a page of its own remote API.
  // Its state file is separate, so a bad catalog on one route cannot poison
  // the other's cache.
  try {
    cc = mountCommandCode(ctx, {
      relay,
      version: PKG_VERSION,
      log: (level, message) => pushLog(level, `[Command Code] ${message}`),
      editRoute,
    })
    if (typeof cc?.dispose === 'function') ctx.effect(() => () => cc.dispose())
  } catch (error) {
    cc = null
    ccMountError = `Command Code 探活未挂载：${error?.message ?? error}`
    pushLog('warn', ccMountError)
  }

  // ── OpenDesign Router probe half (own service, own Remote namespace) ──────
  // OpenDesign is plan-backed like the other two subscriptions, but it is a
  // plain OpenAI-compatible relay with no session header and no usage
  // endpoint, so it does not ride the opencode-go pass or share the CC
  // snapshot: a separate `odprobe` service keeps its catalog cache, state
  // file and logs independent, exactly like the free probes.
  try {
    const odMounted = mountOpenDesign(ctx, {
      relay,
      version: PKG_VERSION,
      log: (level, message) => pushLog(level, `[OpenDesign] ${message}`),
      editRoute,
    })
    od = odMounted.service
    if (Array.isArray(odMounted.missing) && odMounted.missing.length > 0) {
      pushLog('error', `OpenDesign 探活方法未实现：${odMounted.missing.join(', ')}`)
    }
    if (typeof odMounted.dispose === 'function') ctx.effect(() => () => odMounted.dispose())
  } catch (error) {
    od = null
    odMountError = `OpenDesign 探活未挂载：${error?.message ?? error}`
    pushLog('warn', odMountError)
  }

  // Schedule check every 30 seconds, using the timer service when present.
  const tick = () => {
    const ccBusy = cc && typeof cc.status === 'function' && cc.status().running === true
    const odBusy = od && typeof od.status === 'function' && od.status().running === true
    if (!schedule.enabled || running || refreshAllRunning || ccBusy || odBusy) return
    // A successful refresh less than two minutes ago already satisfies any
    // schedule slot; do not immediately run a second one.
    if (lastResult && lastResult.ok) {
      const lastAt = Date.parse(lastResult.at)
      if (Number.isFinite(lastAt) && Date.now() - lastAt < 120_000) return
    }
    const d = new Date()
    let due = false

    if (schedule.mode === 'interval') {
      // Interval mode runs on an anchored grid, not a countdown from the last
      // completion: a slow refresh never pushes the next firing back (and a
      // clock rollback only makes this run late, never lost).
      if (armedAt === 0) {
        armedAt = Date.now()
        schedulePersist()
        return
      }
      const posture = intervalDue(armedAt, schedule.intervalMin, Date.now())
      if (!posture.due) return
      armedAt = posture.nextArmedAt
      due = true
    } else {
      // Daily / weekly: fire at the configured minute, with a short catch-up
      // window so a sleep or a long manual refresh does not skip the day.
      const [targetHour, targetMinute] = schedule.time.split(':').map(Number)
      const minutesNow = d.getHours() * 60 + d.getMinutes()
      const dueAfter = minutesNow - (targetHour * 60 + targetMinute)
      if (dueAfter < 0 || dueAfter > SCHEDULE_GRACE_MIN) return
      const key = `${d.toDateString()}|${schedule.time}`
      if (key === lastFiredKey) return
      if (schedule.mode === 'weekly') {
        const day = d.getDay() === 0 ? 7 : d.getDay()
        // An emptied weekday list means "no day selected": the weekly mode
        // simply never fires, which is what the user asked for.
        if (!schedule.weekdays.length || !schedule.weekdays.includes(day)) return
      }
      lastFiredKey = key
      due = true
    }

    if (!due) return
    // Only the anchor is stored here: `lastFiredAt` records the *completion*
    // of a run and is set where the run finishes.
    schedulePersist()
    void runRefresh(schedule.mode === 'interval' ? `定时·每${schedule.intervalMin}分钟` : '定时', { force: false })
  }

  function disposeHandle(handle) {
    if (typeof handle === 'function') return handle
    if (handle && typeof handle === 'object') {
      for (const key of ['dispose', 'stop', 'cancel']) {
        if (typeof handle[key] === 'function') return () => handle[key]()
      }
      if (typeof handle[Symbol.dispose] === 'function') return () => handle[Symbol.dispose]()
    }
    if (handle !== undefined && handle !== null) return () => clearInterval(handle)
    return () => {}
  }

  // DSH 0.4 moved the timer service to `std:timer`; keep `ctx.timer` as a
  // fallback so older hosts and unit-test contexts still activate.
  const timer = ctx.std?.timer || ctx.get('std:timer') || ctx.timer
  const handle = timer && typeof timer.interval === 'function'
    ? timer.interval(tick, 30_000)
    : setInterval(tick, 30_000)
  const stopTick = disposeHandle(handle)

  ctx.effect(() => () => {
    disposed = true
    stopTick()
    if (persistTimer) clearTimeout(persistTimer)
    if (activeAbort) {
      try { activeAbort.abort() } catch { /* already settled */ }
    }
    usageLedger.dispose()
    persistNow()
  })
}

export default { name: 'opencodego-buddy', inject, apply }
