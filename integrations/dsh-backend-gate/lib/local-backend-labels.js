import { STRATA_ENDPOINTS } from './strata-endpoints.js'

export const LOCAL_BACKEND_LABELS = Object.freeze({
  qwen: 'Qwen',
  maya: 'Maya',
  hyperinkling: 'Hyperinkling',
  'jake-ai4': 'Jake AI4',
  ...Object.fromEntries(Object.entries(STRATA_ENDPOINTS).map(([id, entry]) => [id, entry.label ?? 'Strata'])),
})
