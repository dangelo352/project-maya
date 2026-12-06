// The DSH gate and the TPS plugin use these same loopback engine endpoints.
export const STRATA_ENDPOINTS = Object.freeze({
  'strata-qwen4': { port: 18044 },
  'strata-qwen4-fused': { port: 18049, direct: true, label: 'Strata IQ4_XS' },
  'strata-qwen4-lysios': { port: 18050, requiresDirect: true, label: 'Strata Lysios' },
  'strata-qwen4-dealign': { port: 18060, requiresDirect: true, label: 'Strata Dealign' },
})

export const STRATA_URLS = Object.freeze(Object.fromEntries(
  Object.entries(STRATA_ENDPOINTS).map(([name, { port }]) => [name, `http://127.0.0.1:${port}`]),
))
