/**
 * Route-independent catalog planning and state sanitizing.
 *
 * Two halves of the plugin now maintain an OpenAI-compatible subscription
 * catalog: the opencode-go route and the Command Code route. They differ only
 * in endpoint, credential name and display strings; the questions are the
 * same — "which advertised models still answer?", "which may be probed again
 * yet?", "what do we write back?" — so the logic below is shared instead of
 * copied. Keeping it in one module also means a fix to the negative-cache or
 * trust-window rules lands on both routes at once.
 *
 * Nothing here talks to the network or to the config editor: these are pure
 * functions (plus a handful of bound constants), which is what makes them
 * cheap to test.
 */
import { createHash } from 'node:crypto'

/** Trust a fingerprint-matching catalog this long before re-probing everything. */
export const CATALOG_TRUST_MS = 12 * 60 * 60 * 1000
/** Negative-cache lifetimes: model-level refusal vs. transient failure. */
export const NEG_HARD_MS = 24 * 60 * 60 * 1000
export const NEG_SOFT_MS = 10 * 60 * 1000

/** Upper bounds for state read back from disk: a corrupt or foreign file must not grow unbounded. */
export const STATE_MAX_BYTES = 1_000_000
export const STATE_MAX_NEGATIVES = 200
export const STATE_MAX_USABLE_IDS = 500

export function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0
}

/** Classify a probe HTTP status into ok / hard (model-level) / soft / auth. */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 401) return 'auth'
  if (status === 400 || status === 403 || status === 404 || status === 410 || status === 422) return 'hard'
  // 0 (network), 408, 409, 425, 429, 5xx: retry later, do not drop the model.
  return 'soft'
}

/** Stable fingerprint over the advertised catalog (ids + the fields we write). */
export function fingerprintModels(models) {
  const payload = models.map((m) => {
    const inputs = Array.isArray(m?.modalities?.input) ? m.modalities.input : []
    return [m?.id, m?.name ?? '', inputs.join('+'), m?.limit?.context ?? m?.context_length ?? '', m?.limit?.output ?? ''].join('|')
  }).join('\n')
  return createHash('sha256').update(payload).digest('hex')
}

/**
 * Decide which advertised models need a probe.
 *
 * - `force`: probe everything (manual refresh), including long-term-blocked ids.
 * - fingerprint match + cache younger than `trustMs`: reuse known-usable ids
 *   and probe only ids the cache has never explained.
 * - otherwise: probe everything except ids with an active negative entry.
 *
 * Models carried over from the previous catalog are returned separately so a
 * transient failure never silently shrinks the catalog.
 */
export function planCatalog({
  advertisedIds = [],
  negatives = {},
  prevUsable = [],
  force = false,
  cacheAt = 0,
  cacheFingerprint = '',
  fingerprint = '',
  now = Date.now(),
  trustMs = CATALOG_TRUST_MS,
} = {}) {
  const all = []
  const seen = new Set()
  for (const id of advertisedIds) {
    if (!isNonEmpty(id)) continue
    const value = String(id)
    if (seen.has(value)) continue
    seen.add(value)
    all.push(value)
  }
  const entryOf = (id) => (negatives && typeof negatives === 'object' ? negatives[id] : undefined)
  const active = (id) => {
    const entry = entryOf(id)
    return !!entry && Number(entry.until) > now
  }
  const hardActive = (id) => {
    const entry = entryOf(id)
    return !!entry && entry.hard === true && Number(entry.until) > now
  }
  const previous = new Set(prevUsable.filter(isNonEmpty))
  const trusted = !force
    && cacheAt > 0
    && fingerprint !== ''
    && cacheFingerprint === fingerprint
    && now - cacheAt < trustMs

  const carry = all.filter((id) => previous.has(id) && !hardActive(id))
  const probe = []
  const skipped = []

  for (const id of all) {
    if (!force && hardActive(id)) {
      skipped.push({ id, reason: '长期不可用（负缓存）' })
      continue
    }
    if (!force && active(id)) {
      skipped.push({ id, reason: '近期失败（负缓存）' })
      continue
    }
    if (trusted && previous.has(id)) continue
    probe.push(id)
  }

  return { probe, carry, skipped, trusted }
}

/**
 * Mark state entries for ids the provider no longer advertises.
 *
 * A retired model must not keep the `ok` verdict from the day it last
 * answered — the panel would show it as usable forever. The entry is kept
 * (so its place in the list is explained) but turned into `excluded` with a
 * note, instead of being silently dropped or left green. Returns the updated
 * map plus the retired ids so the caller can log the change.
 */
export function markRetired(states, advertisedIds, at = Date.now()) {
  const advertised = new Set(advertisedIds)
  const out = { ...(states || {}) }
  const retired = []
  for (const id of Object.keys(out)) {
    if (advertised.has(id)) continue
    out[id] = { ...(out[id] || {}), kind: 'excluded', status: 0, note: '已不在订阅列表', ms: 0, at }
    retired.push(id)
  }
  return { states: out, retired }
}

/** Build a model entry from one /models record. */
export function toModel(m) {
  const inputs = Array.isArray(m?.modalities?.input) ? m.modalities.input : []
  const input = ['text']
  if (inputs.some((v) => String(v).startsWith('image'))) input.push('image')
  const context = m?.limit?.context ?? m?.context_length
  const output = m?.limit?.output ?? m?.max_completion_tokens
  const rawName = m?.name
  const model = {
    id: typeof m?.id === 'string' ? m.id : String(m?.id ?? ''),
    name: typeof rawName === 'string' && rawName.trim() ? rawName : String(m?.id ?? ''),
    input,
  }
  // llm-pi-ai refuses a capacity that is present but not a positive integer,
  // and falls back to the route default when the key is absent — so an
  // unpublished limit must be omitted rather than written as null.
  if (Number.isInteger(context) && context > 0) model.contextWindow = context
  if (Number.isInteger(output) && output > 0) model.maxTokens = output
  return model
}

/** Stable signature of a written model list, used to skip a no-op config edit. */
export function modelSignature(list) {
  return (Array.isArray(list) ? list : []).map((m) => {
    if (typeof m === 'string') return `s:${m}`
    if (!m || typeof m !== 'object') return ''
    return [
      m.id,
      m.name ?? '',
      Array.isArray(m.input) ? m.input.join('+') : '',
      m.contextWindow ?? '',
      m.maxTokens ?? '',
    ].join('|')
  }).join('\n')
}

export function sanitizeNegatives(input, nowMs = Date.now()) {
  const out = {}
  if (!input || typeof input !== 'object') return out
  let kept = 0
  for (const [id, value] of Object.entries(input)) {
    if (kept >= STATE_MAX_NEGATIVES) break
    if (!isNonEmpty(id) || !value || typeof value !== 'object') continue
    const until = Number(value.until)
    if (!Number.isFinite(until) || until <= nowMs) continue
    out[id] = {
      hard: value.hard === true,
      until,
      status: Number(value.status) || 0,
      reason: typeof value.reason === 'string' ? value.reason.slice(0, 160) : '',
    }
    kept += 1
  }
  return out
}

const MODEL_KIND = new Set(['ok', 'dead', 'slow', 'carried', 'excluded'])

export function sanitizeModelStates(input) {
  const out = {}
  if (!input || typeof input !== 'object') return out
  for (const [id, value] of Object.entries(input)) {
    if (!isNonEmpty(id) || !value || typeof value !== 'object') continue
    const kind = MODEL_KIND.has(value.kind) ? value.kind : 'slow'
    out[id] = {
      kind,
      status: Number(value.status) || 0,
      note: typeof value.note === 'string' ? value.note.slice(0, 160) : '',
      ms: Number.isFinite(Number(value.ms)) && Number(value.ms) >= 0 ? Number(value.ms) : 0,
      // A hand-edited (or corrupted) timestamp above the Date range would make
      // `new Date(at).toISOString()` throw inside the status poll and take the
      // whole card down. Clamp it to "about now" instead.
      at: Math.min(Number(value.at) > 0 ? Number(value.at) : 0, Date.now() + 86_400_000),
    }
  }
  return out
}

export function sanitizeLastRun(input) {
  if (!input || typeof input !== 'object') return null
  const at = typeof input.at === 'string' ? input.at : ''
  if (!at) return null
  const out = {
    at,
    elapsedMs: Number.isFinite(Number(input.elapsedMs)) ? Number(input.elapsedMs) : 0,
    ok: input.ok !== false,
    error: typeof input.error === 'string' ? input.error : '',
    total: Number.isFinite(Number(input.total)) ? Number(input.total) : 0,
    usable: Number.isFinite(Number(input.usable)) ? Number(input.usable) : 0,
    probed: Number.isFinite(Number(input.probed)) ? Number(input.probed) : 0,
  }
  // The Command Code half also shows which ids a run added or removed; the
  // opencode-go half keeps those in `lastResult` only, so these are optional.
  if (Number.isFinite(Number(input.count))) out.count = Number(input.count)
  for (const key of ['added', 'removed']) {
    if (Array.isArray(input[key])) out[key] = input[key].filter(isNonEmpty).slice(0, STATE_MAX_USABLE_IDS)
  }
  if (typeof input.changed === 'boolean') out.changed = input.changed
  if (input.listOnly === true) out.listOnly = true
  if (typeof input.trigger === 'string') out.trigger = input.trigger
  return out
}

export function sanitizeAdvertised(input) {
  if (!Array.isArray(input)) return []
  const out = []
  const seen = new Set()
  for (const item of input) {
    const id = typeof item === 'string' ? item : (item && isNonEmpty(item.id) ? String(item.id) : '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = item && typeof item === 'object' && isNonEmpty(item.name) ? String(item.name) : id
    out.push({ id, name })
    if (out.length >= STATE_MAX_USABLE_IDS) break
  }
  return out
}
