import { readFile } from 'node:fs/promises'

const directory = process.platform === 'win32'
  ? '\\\\wsl.localhost\\Ubuntu\\run\\dsh-prefill-progress'
  : '/run/dsh-prefill-progress'

export function validatePrefill(sample, startedAt, now = Date.now()) {
  if (sample?.state !== 'reading' || !Number.isFinite(sample.updatedAt)
    || sample.updatedAt < startedAt || now - sample.updatedAt > 2500 || sample.updatedAt > now + 1000) return null
  const { prompt_read, prompt_total, prefill_tok_s_mean } = sample
  if (!Number.isInteger(prompt_read) || !Number.isInteger(prompt_total)
    || prompt_read < 0 || prompt_read > prompt_total || prompt_total <= 0) return null
  return { state: 'reading', prompt_read, prompt_total,
    prefill_tok_s_mean: Number.isFinite(prefill_tok_s_mean) && prefill_tok_s_mean > 0 ? prefill_tok_s_mean : null }
}

export async function readVllmPrefill(backend, startedAt) {
  if (backend !== 'qwen' && backend !== 'hyperinkling') return null
  const separator = process.platform === 'win32' ? '\\' : '/'
  try {
    const data = await readFile(directory + separator + backend + '.json', {
      encoding: 'utf8', signal: AbortSignal.timeout(700),
    })
    return validatePrefill(JSON.parse(data), startedAt)
  } catch { return null }
}

export function createSlotPrefillObserver() {
  let previous
  return (slots, now = Date.now()) => {
    if (!Array.isArray(slots)) return null
    const running = slots.filter(slot => slot.is_processing === true)
    if (running.length !== 1) { previous = undefined; return null }
    const slot = running[0]
    // The shipped /slots "n_prompt_tokens" is the slot's growing token store.
    // Only use a total when the server explicitly reports the whole task size.
    const total = slot.n_prompt_tokens_total
    const computed = slot.n_prompt_tokens_processed
    const cached = slot.n_prompt_tokens_cache
    if (!Number.isInteger(slot.id_task) || !Number.isInteger(computed) || computed < 0
      || !Number.isInteger(cached) || cached < 0 || slot.next_token?.[0]?.n_decoded !== 0) {
      previous = undefined
      return null
    }
    const same = previous?.id === slot.id_task && now > previous.now
    const speed = same && computed > previous.computed
      ? (computed - previous.computed) * 1000 / (now - previous.now) : null
    previous = { id: slot.id_task, now, computed }
    const wholePrompt = Number.isInteger(total) && total > 0 && total >= computed + cached ? total : null
    return { state: 'reading', prompt_read: computed + cached, prompt_total: wholePrompt, prefill_tok_s_mean: speed }
  }
}
