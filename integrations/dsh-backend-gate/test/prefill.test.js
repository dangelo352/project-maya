import test from 'node:test'
import assert from 'node:assert/strict'
import { createBackendClients, summarizeBackendStatus } from '../lib/index.js'
import { mount, prefillView } from '../client-src.js'

const live = (extra = {}) => ({ state: 'reading', prompt_read: 6144, prompt_total: 10000,
  prompt_reused: 4096, prefill_tok_s_mean: 1024, ...extra })
const snapshot = (activity = live(), extra = {}) => ({ sessionId: 'current', backend: 'maya',
  model: 'Inkling', phase: 'serving', observed: true, startedAt: 100,
  backendStatus: { state: 'ready', activity }, ...extra })
const response = data => ({ ok: true, json: async () => data })

test('Maya health and metrics run concurrently and expose only sanitized live activity', async () => {
  const calls = []
  let finishHealth
  const health = new Promise(resolve => { finishHealth = () => resolve(response({ status: 'ok', model: 'Inkling' })) })
  const clients = createBackendClients({ fetchImpl: async (url, options) => {
    calls.push([url, options])
    if (url.endsWith('/health')) return health
    if (url.endsWith('/metrics')) return response({ live: { ...live(), prompt: 'secret', history: ['secret'] },
      history: ['private'], tail: 'private log' })
    throw Error(`unexpected ${url}`)
  } })
  const pending = clients.status('maya', 1000)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map(([url]) => url.split('/').at(-1)), ['health', 'metrics'])
  assert.ok(calls.every(([, options]) => options.signal instanceof AbortSignal && !options.method))
  finishHealth()
  const result = await pending
  assert.deepEqual(result, { status: 'ok', model: 'Inkling', activity: live() })
  const summary = summarizeBackendStatus('maya', result)
  assert.equal(summary.state, 'ready')
  assert.deepEqual(summary.activity, live())
  assert.equal(JSON.stringify(summary).includes('secret'), false)
  assert.equal(JSON.stringify(summary).includes('private'), false)
})

test('unavailable or malformed Maya metrics preserve health without inventing activity', async () => {
  for (const metrics of [null, {}, { live: {} }, { live: { state: 'bogus' } }, new Error('offline')]) {
    const clients = createBackendClients({ fetchImpl: async url => {
      if (url.endsWith('/health')) return response({ status: 'ok' })
      if (metrics instanceof Error) throw metrics
      return response(metrics)
    } })
    assert.deepEqual(await clients.status('maya', 1000), { status: 'ok' })
  }
  const clients = createBackendClients({ fetchImpl: async url => {
    if (url.endsWith('/health')) throw Error('health offline')
    return response({ live: live() })
  } })
  await assert.rejects(clients.status('maya', 1000), /health offline/)
})

test('Maya summary drops arbitrary fields and invalid numeric readings; other backend summaries stay intact', () => {
  const summary = summarizeBackendStatus('maya', { status: 'ok', live: live({
    prompt_read: '100', prompt_total: -1, prompt_reused: Infinity, prefill_tok_s_mean: NaN, tail: 'secret',
  }) })
  assert.deepEqual(summary.activity, { state: 'reading', prompt_read: null, prompt_total: null,
    prompt_reused: null, prefill_tok_s_mean: null })
  assert.equal(summarizeBackendStatus('qwen', { parked_model: 'Qwen' }).state, 'parked')
  assert.deepEqual(summarizeBackendStatus('hyperinkling', { sleeping: true }), { state: 'sleeping' })
})

test('Dealign exposes native batch prefill counts when only one slot can own the sample', () => {
  const live = { state: 'reading', generated: 0, prompt_read: null, prompt_total: null, slots: [
    { state: 'idle' },
    { state: 'reading', prompt_read: 28_200, prompt_tokens: 64_000 },
  ] }
  const status = { status: 'ok', loaded: true, live }
  const one = summarizeBackendStatus('strata-qwen4-dealign', status)
  assert.equal(prefillView({ backendStatus: one }).label, 'Prefill 28K / 64K')
  const two = summarizeBackendStatus('strata-qwen4-dealign', {
    ...status, live: { ...live, slots: [...live.slots, { state: 'decoding' }] },
  })
  assert.equal(two.activity.prompt_read, null)
  assert.equal(two.activity.prompt_total, null)
})

test('prefill uses actual processed/total and remaining measured rate without subtracting reuse twice', () => {
  const view = prefillView(snapshot())
  assert.equal(view.processed, 6144)
  assert.equal(view.total, 10000)
  assert.equal(view.percent, 61.44)
  assert.equal(view.etaSeconds, 4)
  assert.equal(view.label, 'Prefill 6K / 10K - ETA 4s')
  assert.equal(prefillView(snapshot(live({ prompt_read: 0 }))).percent, 0)
  assert.equal(prefillView(snapshot(live({ prompt_read: 10000 }))).percent, 100)
})

test('unknown, nonpositive or invalid rates never produce ETA', () => {
  for (const rate of [null, undefined, 0, -1, NaN, Infinity, '1024']) {
    const view = prefillView(snapshot(live({ prefill_tok_s_mean: rate })))
    assert.equal(view.etaSeconds, null)
    assert.equal(view.percent, 61.44)
    assert.doesNotMatch(view.label, /ETA/)
  }
})

test('invalid counts never produce a percentage or ETA; idle/generating/stale samples are not prefill', () => {
  for (const extra of [{ prompt_read: -1 }, { prompt_read: null }, { prompt_read: '10' },
    { prompt_read: 10001 }, { prompt_total: 0 }, { prompt_total: NaN }, { prompt_total: Infinity }]) {
    const view = prefillView(snapshot(live(extra)))
    assert.equal(view.percent, null)
    assert.equal(view.etaSeconds, null)
    assert.match(view.label, /progress unavailable/)
    assert.doesNotMatch(view.label, /ETA/)
  }
  for (const state of ['idle', 'generating', 'unknown']) assert.equal(prefillView(snapshot(live({ state }))), null)
  assert.equal(prefillView(snapshot(live(), { statusUnavailable: true })), null)
})

// Hook host renders the actual component without a browser, bundle, or server.
function host(fetchImpl, running = true, sessions) {
  let component, cursor = 0
  const values = [], effects = [], cleanups = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const i = cursor++
      if (!(i in values)) values[i] = initial
      return [values[i], value => { values[i] = typeof value === 'function' ? value(values[i]) : value }]
    },
    useEffect(effect, deps) {
      const i = cursor++
      if (!values[i] || deps.some((value, j) => value !== values[i][j])) {
        values[i] = deps
        effects.push(() => { cleanups[i]?.(); cleanups[i] = effect() })
      }
    },
  }
  mount(React, { inject: (_, register) => register(), register: (_, value) => { component = value } }, {}, fetchImpl, sessions)
  return {
    render(nextRunning = running) {
      running = nextRunning
      cursor = 0
      const tree = component({ sessionId: 'current', useSession: selector => selector({ running }) })
      effects.splice(0).forEach(run => run())
      return tree
    },
    cleanup() { cleanups.forEach(cleanup => cleanup?.()) },
  }
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('the compaction card renders a measured bar and shows percentage and prefill speed', async () => {
  const source = {
    getSnapshot: () => ({ entries: [{
      type: 'compaction/start', time: Date.now(), data: { compactionId: 'compact' },
    }] }),
    subscribe: () => () => {},
  }
  const ui = host(async url => response(url.includes('?')
    ? snapshot(live(), { scopedActivity: true }) : null), false, { binding: () => ({ eventSource: source }) })
  try {
    ui.render(); await settle()
    const tree = ui.render()
    const bar = tree.children.find(child => child?.props?.role === 'progressbar')
    assert.equal(tree.props['data-maya-model-switch'], 'compacting')
    assert.equal(bar.props['aria-label'], 'Compaction prefill')
    assert.equal(bar.props['aria-valuenow'], 6144)
    assert.match(bar.props['aria-valuetext'], /61\.4% · 1,024 tok\/s prefill/)
    assert.equal(bar.children[0].props.style.width, '61.44%')
  } finally { ui.cleanup() }
})

test('rendered session prefill shows the measured progress and speed', async () => {
  const ui = host(async url => response(url === '/api/dsh-server-tps'
    ? { state: 'live', tps: 99 } : snapshot(live(), { scopedActivity: true })))
  try {
    ui.render(); await settle()
    const tree = ui.render()
    assert.equal(tree.props['data-maya-model-switch'], 'prefill')
    const bar = tree.children.find(child => child?.props?.role === 'progressbar')
    assert.equal(bar.props['aria-label'], 'Prompt prefill')
    assert.equal(bar.props['aria-valuenow'], 6144)
    assert.equal(bar.props['aria-valuemax'], 10000)
    assert.equal(bar.children[0].props.style.width, '61.44%')
    assert.equal(bar.props['aria-valuetext'], '6144 / 10000 tokens')
  } finally { ui.cleanup() }
})

for (const globalFallback of [false, true]) test('another request cannot show a progress card during a running chat (' + globalFallback + ')', async () => {
  const activity = live()
  const ui = host(async url => {
    if (url === '/api/dsh-server-tps') return response({ state: 'live', tps: 162 })
    if (url.includes('?')) return response(globalFallback ? null : snapshot(activity, { scopedStream: true, scopedActivity: false }))
    return response(snapshot(activity, { sessionId: 'other' }))
  })
  try {
    ui.render(); await settle()
    assert.equal(ui.render(), null)
  } finally { ui.cleanup() }
})
test('rendered reading state with missing totals suppresses TPS without fake progress or ETA', async () => {
  const ui = host(async url => response(url === '/api/dsh-server-tps'
    ? { state: 'live', tps: 99 } : snapshot(live({ prompt_total: null }), { scopedActivity: true })))
  try {
    ui.render(); await settle()
    const tree = ui.render()
    assert.equal(tree.props['data-maya-model-switch'], 'prefill')
    assert.equal(tree.children.some(child => child?.props?.role === 'progressbar'), false)
    const label = tree.children.find(child => child?.type === 'span')
    assert.match(label.children[0], /Prefill - progress unavailable/)
    assert.doesNotMatch(label.children[0], /ETA|generating/)
  } finally { ui.cleanup() }
})


test('large prefill label is compact while counts and ETA remain real', () => {
  const view = prefillView(snapshot(live({ prompt_read: 34000, prompt_total: 95000, prefill_tok_s_mean: 1000 })))
  assert.equal(view.label, 'Prefill 34K / 95K - ETA 1m 1s')
  assert.equal(view.processed, 34000)
  assert.equal(view.total, 95000)
  assert.match(view.title, /34000 \/ 95000 tokens/)
  assert.match(view.title, /shared across sessions/)
  assert.equal(prefillView(snapshot(live({ prompt_read: 25, prompt_total: 100 }))).label, 'Prefill 25 / 100 - ETA 1s')
})

test('a stopped chat hides its previous prefill immediately', async () => {
  const ui = host(async url => response(url === '/api/dsh-server-tps'
    ? { state: 'live', tps: 162 } : snapshot(live(), { scopedActivity: true })))
  try {
    ui.render(); await settle()
    assert.equal(ui.render().props['data-maya-model-switch'], 'prefill')
    assert.equal(ui.render(false), null)
  } finally { ui.cleanup() }
})

test('ordinary decode leaves throughput to the TPS counter', async () => {
  const ui = host(async url => response(url === '/api/dsh-server-tps'
    ? { state: 'live', tps: 162 } : snapshot(live({ state: 'generating' }), {
      scopedActivity: true, scopedStream: true, requestStage: 'generating',
    })))
  try {
    ui.render(); await settle()
    assert.equal(ui.render(), null)
  } finally { ui.cleanup() }
})

test('a scoped queue can still explain why output has not started', async () => {
  const ui = host(async url => response(url === '/api/dsh-server-tps'
    ? { state: 'idle' } : snapshot(null, { scopedStream: true, requestStage: 'queued' })))
  try {
    ui.render(); await settle()
    const label = ui.render().children.find(child => child?.children?.[0] === 'Queued at model server')
    assert.ok(label)
  } finally { ui.cleanup() }
})
