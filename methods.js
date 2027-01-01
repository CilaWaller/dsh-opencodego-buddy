/**
 * Single source of truth for the Remote method surface.
 *
 * Imported by:
 *   - `typert.host.js` (builds the host Typert manifest),
 *   - `index.js` (asserts the service implements everything declared here),
 *   - `client.js` keeps its own descriptor list (it must not import host files)
 *     but validates the mounted API against the same method names at startup.
 *
 * Adding a method here and implementing it on the service is enough for the
 * host half; the client adds one `desc()` line and the runtime check will
 * report any drift instead of leaking a silent 404.
 */

export const METHODS = [
  /** Provider discovery: every provider is active at once. */
  { method: 'providers', params: [], result: 'ProvidersResult' },
  /** Refresh every configured provider in sequence (the Refresh page's button). */
  { method: 'refreshAll', params: [{ name: 'force', type: 'boolean' }], result: 'RefreshResult' },
  { method: 'refresh', params: [{ name: 'force', type: 'boolean' }], result: 'RefreshResult' },
  { method: 'abort', params: [], result: 'AbortResult' },
  /** Command Code's own refresh/cancel (the CC page's buttons). */
  { method: 'ccRun', params: [{ name: 'force', type: 'boolean' }], result: 'RefreshResult' },
  { method: 'ccAbort', params: [], result: 'AbortResult' },
  /** Empty the Command Code log ring (the CC page's clear button). */
  { method: 'ccClearLogs', params: [], result: 'ClearResult' },
  /** OpenDesign's own refresh/cancel/clear (the OD page's buttons). */
  { method: 'odRun', params: [], result: 'RefreshResult' },
  { method: 'odAbort', params: [], result: 'AbortResult' },
  { method: 'odClearLogs', params: [], result: 'ClearResult' },
  /** Rewrite one route's catalog to the reader's checked ids ('og'|'cc'|'od'|'nv'|'amd'|'sn'). */
  { method: 'applyCatalog', params: [{ name: 'scope', type: 'string' }, { name: 'ids', type: 'array' }], result: 'ClearResult' },
  {
    method: 'status',
    params: [
      { name: 'cursor', type: 'number' },
      { name: 'epoch', type: 'number' },
    ],
    result: 'StatusResult',
  },
  { method: 'setSchedule', params: [{ name: 'next', type: 'Schedule' }], result: 'Schedule' },
  { method: 'clearLogs', params: [], result: 'ClearResult' },
  { method: 'usage', params: [], result: 'UsageResult' },
  { method: 'refreshUsage', params: [], result: 'UsageResult' },
  /** Local usage ledger for the usage page (real traffic through both routes). */
  { method: 'ledger', params: [], result: 'UsageLedger' },
]

export const METHOD_NAMES = METHODS.map((m) => m.method)
