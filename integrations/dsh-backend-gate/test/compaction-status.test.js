import test from 'node:test'
import assert from 'node:assert/strict'
import { compactionLifecycle, compactionProgress } from '../client-src.js'
import { createSlotPrefillObserver, validatePrefill } from '../lib/prefill-progress.js'
const event=(type,time,id='c1',extra={})=>({type:'event',event:{type,time,data:{compactionId:id,...extra}}})
test('compaction status follows start, summary, and end events',()=>{
 const start=event('compaction/start',1000)
 assert.equal(compactionLifecycle([start]).phase,'compacting')
 const summary=event('compaction/summary',2000)
 assert.equal(compactionLifecycle([start,summary]).phase,'saving-summary')
 const end=event('compaction/end',3000)
 assert.deepEqual(compactionLifecycle([start,summary,end]),{id:'c1',phase:'compacted',startedAt:1000,finishedAt:3000})
})
test('failed compaction is shown as failed, never success',()=>{
 assert.equal(compactionLifecycle([event('compaction/start',1000),event('compaction/end',2000,'c1',{error:['failed']})]).phase,'compaction-error')
})
test('unrelated end cannot clear another compaction; aborted turn clears stale activity',()=>{
 assert.equal(compactionLifecycle([event('compaction/start',1000),event('compaction/end',2000,'other')]).phase,'compacting')
 assert.equal(compactionLifecycle([event('compaction/start',1000),event('turn/end',2000,'unused',{reason:{kind:'aborted'}})]),null)
})

test('compaction reading uses scoped prefill even if an old decode rate is present', () => {
  const snapshot = { scopedActivity: true, backendStatus: { activity: {
    state: 'reading', prompt_read: 42_000, prompt_total: 90_000, prefill_tok_s_mean: 800,
  } } }
  const rate = { state: 'live', tps: 98 }
  const progress = compactionProgress('compacting', snapshot, rate)
  assert.equal(progress.label, 'Compacting · 46.7% · 800 tok/s prefill · reading 42K / 90K - ETA 1m 0s')
  assert.equal(progress.prefill.processed, 42_000)
  assert.equal(compactionProgress('compacting', { ...snapshot, scopedActivity: false }, rate).prefill, undefined)
})

test('summary output is a live count, and saving supersedes engine telemetry', () => {
  const snapshot = { scopedActivity: true, backendStatus: { activity: { state: 'generating', generated: 1200 } } }
  assert.equal(compactionProgress('compacting', snapshot, null).label, 'Compacting · writing summary · 1,200 tokens')
  assert.equal(compactionProgress('saving-summary', snapshot, null).label, 'Saving conversation summary')
  assert.equal(compactionProgress('compacting', { ...snapshot, statusUnavailable: true }, null).label,
    'Compacting · waiting for summary progress')
})

test('providers without engine telemetry still show the summary stream phase', () => {
  const remote = { scopedStream: true }
  assert.equal(compactionProgress('compacting', remote, null).label, 'Compacting · waiting for model')
  assert.equal(compactionProgress('compacting', { ...remote, requestStage: 'generating' }, null).label,
    'Compacting · writing summary')
})

test('mixed slots show the session summary count without using global prefill, output, or rates', () => {
  const summary = { scopedStream: true, scopedActivity: false, requestStage: 'generating',
    summaryOutput: { tokens: 1200, estimated: true },
    backendStatus: { activity: { state: 'reading', prompt_read: 25, prompt_total: 100, generated: 9900 } } }
  const rate = { state: 'live', tps: 999 }
  assert.deepEqual(compactionProgress('compacting', summary, rate), {
    label: 'Compacting · writing summary · ≈1,200 tokens',
  })
  assert.equal(compactionProgress('compacting', {
    ...summary, summaryOutput: { tokens: 1225, estimated: false },
  }, rate).label, 'Compacting · writing summary · 1,225 tokens')
  assert.equal(compactionProgress('compacting', {
    ...summary, summaryOutput: { ...summary.summaryOutput, estimatedTps: 58.2 },
  }, rate).label, 'Compacting · writing summary · ≈1,200 tokens · ≈58 TPS')
})

test('solo compaction uses native decode speed when aggregate arm telemetry is unavailable', () => {
  const snapshot = { scopedStream: true, scopedActivity: true, requestStage: 'generating',
    backendStatus: { activity: { state: 'generating', generated: 1200, tok_s: 151.6 } } }
  assert.equal(compactionProgress('compacting', snapshot, null).label,
    'Compacting · writing summary · 1,200 tokens · 151.6 TPS')
})

test('durable compaction events supply final summary and compacted token amounts', () => {
  const start = event('compaction/start', 1000)
  const summary = event('compaction/summary', 2000, 'c1', {
    shadowedTokenCount: 78250, usage: { outputTokens: 1234 },
  })
  const saving = compactionLifecycle([start, summary])
  assert.equal(compactionProgress(saving.phase, null, null, saving).label,
    'Saving conversation summary · 1,234 tokens')
  const finished = compactionLifecycle([start, summary, event('compaction/end', 3000)])
  assert.equal(compactionProgress(finished.phase, null, null, finished).label,
    'Compaction finished · ≈78,250 tokens compacted · 1,234 summary tokens')
})

test('legacy Dealign summary events retain a labeled estimate when usage is absent', () => {
  const start = event('compaction/start', 1000)
  const summary = event('compaction/summary', 2000, 'c1', {
    provider: 'strata-qwen4-dealign-local', shadowedTokenCount: 51_200,
    summary: [{ type: 'text', text: 'A short summary.' }],
  })
  const saving = compactionLifecycle([start, summary])
  assert.equal(compactionProgress(saving.phase, null, null, saving).label, 'Saving conversation summary · ≈4 tokens')
  const finished = compactionLifecycle([start, summary, event('compaction/end', 3000)])
  assert.equal(compactionProgress(finished.phase, null, null, finished).label,
    'Compaction finished · ≈51,200 tokens compacted · ≈4 summary tokens')
})

test('a transient error preserves the most recent count only for the current compaction', () => {
  const snapshot = { backend: 'strata-qwen4-dealign', startedAt: 1200, statusUnavailable: true,
    scopedStream: true, summaryOutput: { tokens: 920, estimated: true } }
  assert.equal(compactionProgress('compacting', snapshot, null, { startedAt: 1000 }).label,
    'Compacting · last reported · ≈920 tokens')
  assert.equal(compactionProgress('compacting', snapshot, null, { startedAt: 1800 }).label,
    'Compacting · waiting for summary progress')
})

test('vLLM samples require a fresh timestamp within the active stream and valid counters', () => {
  const sample = { state: 'reading', updatedAt: 1000, prompt_read: 120, prompt_total: 200, prefill_tok_s_mean: 320 }
  assert.equal(validatePrefill(sample, 900, 2000).prefill_tok_s_mean, 320)
  assert.equal(validatePrefill(sample, 1100, 2000), null)
  assert.equal(validatePrefill(sample, 900, 3600), null)
  assert.equal(validatePrefill({ ...sample, prompt_read: 250 }, 900, 2000), null)
})

test('llamAmpere shows measured slot speed and only uses an explicit whole-prompt count', () => {
  const poll = createSlotPrefillObserver()
  const slot = { is_processing: true, id_task: 1, n_prompt_tokens: 50, n_prompt_tokens_processed: 20,
    n_prompt_tokens_cache: 30, next_token: [{ n_decoded: 0 }] }
  assert.equal(poll([slot], 100).prompt_total, null)
  const progress = poll([{ ...slot, n_prompt_tokens_processed: 60, n_prompt_tokens_total: 200 }], 200)
  assert.deepEqual(progress, { state: 'reading', prompt_read: 90, prompt_total: 200, prefill_tok_s_mean: 400 })
  assert.equal(poll([slot, slot], 300), null)
})
