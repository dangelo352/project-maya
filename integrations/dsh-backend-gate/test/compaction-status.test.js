import test from 'node:test'
import assert from 'node:assert/strict'
import { compactionLifecycle, compactionProgress } from '../client-src.js'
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
  assert.equal(progress.label, 'Compacting · reading 42K / 90K - ETA 1m 0s')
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
