/** Remote method table shared by every free-tier probe namespace (nv / amd / sn). */
export const FREE_METHODS = [
  { method: 'refresh', params: [], result: 'ProbeSummary' },
  { method: 'status', params: [], result: 'ProbeStatus' },
  { method: 'applySelection', params: [{ name: 'ids', type: 'array' }], result: 'ClearResult' },
]

export const FREE_METHOD_NAMES = FREE_METHODS.map((m) => m.method)
