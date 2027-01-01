/**
 * Provider registry for the catalog-refresh panel.
 *
 * Every provider is identified by its baseURL, never by the provider key in
 * llm-pi-ai's `providers` dict: a user may rename a route to anything. The
 * classic key remains a fallback for legacy configs that omit baseURL.
 *
 * Two classes of provider are distinguished in the UI:
 *   - 'plan'   plan-backed: oc (OpenCode Go), cc (Command Code), od (OpenDesign)
 *   - 'free'   free-tier endpoints: nv (NVIDIA), amd (AMD Developer), sn (SenseNova)
 * Every provider is active at once: the reader switches the provider page's
 * dropdown instead of picking a subset, and the all-provider refresh covers
 * every configured route.
 */

export const PROVIDERS = [
  {
    id: 'oc',
    label: 'OC',
    name: 'OpenCode Go',
    kind: 'plan',
    base: 'https://opencode.ai/zen/go/v1',
    route: 'opencode-go',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
  },
  {
    id: 'cc',
    label: 'CC',
    name: 'Command Code',
    kind: 'plan',
    base: 'https://api.commandcode.ai/provider/v1',
    route: 'commandcode',
    apiKeyEnv: 'COMMANDCODE_API_KEY',
  },
  {
    id: 'od',
    label: 'OD',
    name: 'OpenDesign',
    kind: 'plan',
    base: 'https://amr-link.open-design.ai/v1',
    route: 'opendesign',
    apiKeyEnv: 'OPENDESIGN_API_KEY',
  },
  {
    id: 'nv',
    label: 'NV',
    name: 'NVIDIA',
    kind: 'free',
    base: 'https://integrate.api.nvidia.com/v1',
    route: 'nvidia',
    apiKeyEnv: 'NVIDIA_API_KEY',
  },
  {
    id: 'amd',
    label: 'AMD',
    name: 'AMD Developer',
    kind: 'free',
    base: 'https://developer.amd.com.cn/radeon/api/v1',
    route: 'amd',
    apiKeyEnv: 'AMD_API_KEY',
  },
  {
    id: 'sn',
    label: 'SN',
    name: 'SenseNova',
    kind: 'free',
    base: 'https://token.sensenova.cn/v1',
    route: 'sensenova',
    apiKeyEnv: 'SENSENOVA_API_KEY',
  },
]

export const PROVIDER_BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]))
export const PROVIDER_IDS = PROVIDERS.map((p) => p.id)
/** The three free-tier providers are probed by the generic free-probe service. */
export const FREE_PROVIDERS = PROVIDERS.filter((p) => p.kind === 'free')

export function normalizeBase(url) {
  return String(url ?? '').trim().replace(/\/+$/, '').toLowerCase()
}

/** Detect a provider id from a provider config's baseURL, falling back to its key. */
export function identifyProvider(key, value) {
  if (!value || typeof value !== 'object') return null
  const url = normalizeBase(value.baseURL)
  if (url) {
    const byUrl = PROVIDERS.find((p) => normalizeBase(p.base) === url)
    if (byUrl) return byUrl.id
  }
  return PROVIDERS.find((p) => p.route === key)?.id ?? null
}

/** Scan every llm-pi-ai provider row and report which providers are configured. */
export function detectProviders(providers) {
  const found = new Map()
  if (!providers || typeof providers !== 'object') return found
  for (const [key, value] of Object.entries(providers)) {
    const id = identifyProvider(key, value)
    if (!id) continue
    const existing = found.get(id)
    if (!existing) {
      const p = PROVIDER_BY_ID.get(id)
      found.set(id, {
        id,
        key,
        name: p.name,
        label: p.label,
        kind: p.kind,
        base: p.base,
        baseURL: isNonEmpty(value.baseURL) ? String(value.baseURL).replace(/\/+$/, '') : p.base,
        apiKeyEnv: isNonEmpty(value.apiKeyEnv) ? String(value.apiKeyEnv) : p.apiKeyEnv,
        modelCount: Array.isArray(value.models)
          ? value.models.filter((m) => m && (typeof m === 'string' || isNonEmpty(m.id))).length
          : 0,
      })
    }
  }
  return found
}

function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0
}

export function planProviders() {
  return PROVIDERS.filter((p) => p.kind === 'plan')
}
