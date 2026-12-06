import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BackendGate, BACKENDS, BACKEND_URLS, apply, createBackendClients, createSwitchStatusHandler,
  summarizeBackendStatus,
} from '../lib/index.js'

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function clients(overrides = {}) {
  const calls = []
  return {
    calls,
    loaded: async backend => { calls.push(['status', backend]); return false },
    unload: async backend => { calls.push(['unload', backend]); return { status: 'unloaded' } },
    ...overrides,
  }
}

test('model selection leaves the resident cache alone by default', () => {
  const configure = config => {
    const hooks = new Map()
    apply({ on: (event, handler) => hooks.set(event, handler), effect() {}, inject() {} }, config)
    return hooks
  }
  const hooks = configure({})
  assert.equal(hooks.has('llm/stream'), true)
  assert.equal(hooks.has('session/event'), false)
  assert.equal(configure({ preloadOnSelection: true }).has('session/event'), true)
})

test('same selected backend is a no-op and aliases map exactly', async () => {
  const io = clients()
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'qwen'
  const release = await gate.acquire('qwen38')
  assert.equal(gate.activeRequests, 1)
  release()
  assert.deepEqual(io.calls, [])
  assert.deepEqual(BACKENDS, {
    'maya-local': 'maya', 'maya-local-compact': 'maya',
    'hyperqwen-local': 'qwen', 'hyperqwen-local-compact': 'qwen',
    'hyperinkling-local': 'hyperinkling', 'hyperinkling-local-compact': 'hyperinkling',
    'strata-qwen4-local': 'strata-qwen4',
    'strata-qwen4-fused-local': 'strata-qwen4-fused',
    'strata-qwen4-lysios-local': 'strata-qwen4-lysios',
    'strata-qwen4-dealign-local': 'strata-qwen4-dealign',
    'jake-ai4-local': 'jake-ai4', 'jake-ai4-local-compact': 'jake-ai4',
    qwen38: 'qwen',
  })
})

test('default qwen38 route shares the same drain and unload gate', async () => {
  const io = clients()
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('qwen38')
  assert.deepEqual(io.calls, [['unload', 'maya']])
  assert.equal(gate.currentBackend, 'qwen')
  release()
})

test('same backend requests overlap without unloading', async () => {
  const io = clients()
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'maya'
  const a = await gate.acquire('maya-local')
  const b = await gate.acquire('maya-local-compact')
  assert.equal(gate.activeRequests, 2)
  a(); b()
  assert.deepEqual(io.calls, [])
})

test('gate tracks the exact active session IDs that block a switch', async () => {
  const io = clients({ unload: async backend => { io.calls.push(['unload', backend]) } })
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('maya-local', 'session-a')
  const switching = gate.selectModel({ provider: 'hyperqwen-local', model: 'qwen3.8-27b', sessionId: 'session-b' })
  await new Promise(resolve => setImmediate(resolve))
  const status = await gate.statusSnapshot()
  assert.equal(status.phase, 'waiting-for-active-request')
  assert.deepEqual(status.blockingSessionIds, ['session-a'])
  release()
  await switching
  assert.equal(gate.currentBackend, 'qwen')
  assert.equal((await gate.statusSnapshot()).phase, 'ready')
})

test('the compaction request keeps its prefill telemetry when another chat owns the switch card', async () => {
  const activity = { state: 'reading', prompt_read: 32, prompt_total: 128, prefill_tok_s_mean: 64 }
  const gate = new BackendGate({ clients: clients({ status: async () => ({ status: 'ok', activity }) }) })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('maya-local-compact', 'compacting-chat')
  gate.switchStatus = { sessionId: 'other-chat', backend: 'qwen', phase: 'waiting' }
  const status = await gate.statusSnapshot('compacting-chat')
  assert.equal(status.scopedActivity, true)
  assert.equal(status.backendStatus.activity.prompt_read, 32)
  assert.equal(await gate.statusSnapshot('unrelated-chat'), null)
  release()
  assert.equal(await gate.statusSnapshot('compacting-chat'), null)
})

test('overlapping local streams keep compaction progress scoped even when another chat owns the gate card', async () => {
  const hooks = new Map()
  const gate = apply({ on: (event, handler) => hooks.set(event, handler), effect() {}, inject() {} })
  gate.currentBackend = 'strata-qwen4-lysios'
  gate.clients.ensure = async () => {}
  let statusCalls = 0
  gate.clients.status = async () => {
    statusCalls++
    return { status: 'ok', live: { state: 'reading', prompt_read: 999, prompt_total: 1000 } }
  }
  const provider = 'strata-qwen4-lysios-local'
  const wrapped = hooks.get('llm/stream')
  const summary = wrapped({ provider, sessionId: 'chat-a', purpose: 'compaction' }, async function* () {
    yield { type: 'reasoning-delta', text: 'ThinkABC' }
    yield { type: 'text-delta', text: 'Summary text' }
    yield { type: 'usage', usage: { outputTokens: 7 } }
  })
  const title = wrapped({ provider, sessionId: 'chat-a', purpose: 'title' }, async function* () {
    yield { type: 'text-delta', text: 'Title'.repeat(100) }
  })
  const other = wrapped({ provider, sessionId: 'chat-b' }, async function* () {
    yield { type: 'text-delta', text: 'Unrelated output'.repeat(100) }
  })
  try {
    await other.next()
    await summary.next()
    await title.next()
    gate.switchStatus = { sessionId: 'chat-b', backend: gate.currentBackend, phase: 'ready' }
    const initial = await gate.statusSnapshot('chat-a')
    assert.equal(initial.scopedStream, true)
    assert.equal(initial.scopedActivity, false)
    assert.equal(initial.requestStage, 'generating')
    assert.deepEqual(initial.summaryOutput, { tokens: 2, estimated: true })
    assert.equal(initial.backendStatus, undefined)
    assert.equal(await gate.statusSnapshot('unrelated-chat'), null)
    assert.equal(statusCalls, 0)
    await summary.next()
    assert.deepEqual((await gate.statusSnapshot('chat-a')).summaryOutput, { tokens: 5, estimated: true })
    await summary.next()
    assert.deepEqual((await gate.statusSnapshot('chat-a')).summaryOutput, { tokens: 7, estimated: false })
    await summary.next()
    assert.equal(await gate.statusSnapshot('chat-a'), null)
  } finally {
    await Promise.all([summary.return(), title.return(), other.return()])
  }
  assert.equal(gate.activeRequests, 0)
  assert.equal(gate.compactionStreams.size, 0)
})

test('request leases preserve transition correctness without a model-selection revision', async () => {
  const gate = new BackendGate({ clients: clients() })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('hyperqwen-local', 'session-q')
  assert.equal(gate.currentBackend, 'qwen')
  assert.equal(gate.activeSessions.get('session-q'), 1)
  release()
  assert.equal(gate.activeSessions.has('session-q'), false)
})

test('native status summaries report backend facts without inventing percentages', () => {
  assert.deepEqual(summarizeBackendStatus('maya', { status: 'ok', model: 'inkling-2-mini', unloaded: true }), {
    state: 'unloaded', model: 'inkling-2-mini', version: null, unloaded: true,
  })
  assert.deepEqual(summarizeBackendStatus('qwen', { loading_model: 'qwen3.8-27b', engine_pid: null }), {
    state: 'loading', model: 'qwen3.8-27b', loading: true, engine: false, error: null,
  })
  assert.deepEqual(summarizeBackendStatus('qwen', { active_model: 'qwen3.8-27b', engine_pid: 123 }), {
    state: 'ready', model: 'qwen3.8-27b', loading: false, engine: true, error: null,
  })
})

test('switch status endpoint is no-store and session scoped', async () => {
  const gate = new BackendGate({ clients: clients({ status: async () => ({ status: 'ok', unloaded: false }) }) })
  gate.switchStatus = {
    sessionId: 'session-a', provider: 'maya-local', model: 'inkling-2-mini', backend: 'maya',
    phase: 'ready', startedAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now(),
  }
  const handler = createSwitchStatusHandler(gate)
  const wrong = await handler(new Request('http://local/api/dsh-model-switch-status?sessionId=session-b'))
  assert.equal(wrong.headers.get('cache-control'), 'no-store')
  assert.equal(await wrong.json(), null)
  const right = await handler(new Request('http://local/api/dsh-model-switch-status?sessionId=session-a'))
  assert.equal((await right.json()).sessionId, 'session-a')
  const badQuery = await handler(new Request('http://local/api/dsh-model-switch-status?other=x'))
  assert.equal(badQuery.status, 400)
  const badMethod = await handler(new Request('http://local/api/dsh-model-switch-status', { method: 'POST' }))
  assert.equal(badMethod.status, 405)
})

test('idle selected backend is rechecked before the next request', async () => {
  const io = clients({ ensure: async backend => { io.calls.push(['ensure', backend]) } })
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('maya-local')
  assert.deepEqual(io.calls, [['ensure', 'maya']])
  release()
})

test('backend switch waits for active calls to drain before unloading', async () => {
  const started = deferred()
  const io = clients({ unload: async backend => { io.calls.push(['unload', backend]); return { status: 'unloaded' } } })
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('maya-local')
  const switching = gate.acquire('hyperqwen-local')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(io.calls, [])
  started.resolve()
  release()
  const releaseQwen = await switching
  assert.deepEqual(io.calls, [['unload', 'maya']])
  assert.equal(gate.currentBackend, 'qwen')
  releaseQwen()
})

test('unload failure rejects the switch and preserves prior backend', async () => {
  const gate = new BackendGate({ clients: clients({ unload: async () => { throw new Error('Maya unload busy') } }) })
  gate.currentBackend = 'maya'
  await assert.rejects(gate.acquire('hyperqwen-local'), /Maya unload busy/)
  assert.equal(gate.currentBackend, 'maya')
  assert.equal(gate.activeRequests, 0)
})

test('switch waits for backend work outside DSH, then fails safely if release cannot be verified', async () => {
  const steps = []
  let probes = 0
  let released = false
  const gate = new BackendGate({ clients: clients({
    loaded: async () => true,
    activity: async () => { steps.push('activity'); return { busy: probes++ === 0 } },
    unload: async () => { steps.push('unload') },
    released: async () => { steps.push('verify'); return released },
    ensure: async () => { steps.push('load') },
  }) })
  gate.currentBackend = 'maya'
  const handoff = gate.acquire('hyperqwen-local')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(steps, ['activity'])
  await assert.rejects(handoff, /Could not verify/)
  assert.deepEqual(steps, ['activity', 'activity', 'unload', 'verify'])
  assert.equal(gate.currentBackend, 'maya')
  assert.equal(gate.transitioning, false)
  released = true
  const done = await gate.acquire('hyperqwen-local')
  assert.deepEqual(steps.slice(-4), ['activity', 'unload', 'verify', 'load'])
  done()
})

test('Maya release confirmation requires the native engine process gauge', async () => {
  let data = 'maya:engine_alive 1\n'
  const io = createBackendClients({ fetchImpl: async url => {
    assert.match(url, /\/metrics\/prometheus$/)
    return new Response(data)
  } })
  assert.equal(await io.released('maya'), false)
  data = '# TYPE maya:engine_alive gauge\r\nmaya:engine_alive 0\r\n'
  assert.equal(await io.released('maya'), true)
  data = '# gauge missing\n'
  assert.equal(await io.released('maya'), false)
})

const bootstrapProbes = Object.keys(BACKEND_URLS).map(backend => ['status', backend])

test('unknown bootstrap probes local endpoints and unloads loaded non-target', async () => {
  const io = clients({
    loaded: async backend => { io.calls.push(['status', backend]); return backend === 'maya' },
  })
  const gate = new BackendGate({ clients: io })
  const release = await gate.acquire('hyperqwen-local')
  assert.deepEqual(io.calls, [
    ...bootstrapProbes, ['unload', 'maya'],
  ])
  assert.equal(gate.currentBackend, 'qwen')
  release()
})

test('unknown bootstrap retains target when it is already loaded', async () => {
  const io = clients({
    loaded: async backend => { io.calls.push(['status', backend]); return backend === 'maya' },
  })
  const gate = new BackendGate({ clients: io })
  const release = await gate.acquire('maya-local')
  assert.deepEqual(io.calls, bootstrapProbes)
  assert.equal(gate.currentBackend, 'maya')
  release()
})

test('bootstrap reserves its backend before waking a competing switch', async () => {
  const statusesReady = deferred()
  const statusStarted = deferred()
  const io = clients({
    loaded: async backend => {
      io.calls.push(['status', backend])
      if (backend === 'maya') {
        statusStarted.resolve()
        await statusesReady.promise
        return true
      }
      return false
    },
  })
  const gate = new BackendGate({ clients: io })
  const mayaRequest = gate.acquire('maya-local')
  await statusStarted.promise
  const qwenRequest = gate.acquire('hyperqwen-local')

  statusesReady.resolve()
  const releaseMaya = await mayaRequest
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(gate.currentBackend, 'maya')
  assert.equal(gate.activeRequests, 1)
  assert.deepEqual(io.calls, bootstrapProbes)

  releaseMaya()
  const releaseQwen = await qwenRequest
  assert.deepEqual(io.calls, [
    ...bootstrapProbes, ['unload', 'maya'],
  ])
  assert.equal(gate.currentBackend, 'qwen')
  releaseQwen()
})

test('Strata starts on demand and reports real activity before yielding the GPU', async () => {
  const model = 'qwen4-35b-a3b-openuncensored-q4-k-m'
  let running = false, loaded = false, state = 'idle'
  const io = createBackendClients({
    startStrata: async () => { running = true },
    fetchImpl: async (url, init) => {
      if (!running) throw new TypeError('fetch failed')
      switch (new URL(url).pathname) {
        case '/health': return Response.json({ loaded, model, max_context: 131072 })
        case '/metrics': return Response.json({ live: { state, queued: 0 } })
        case '/load': assert.equal(init.method, 'POST'); loaded = true; return Response.json({ status: 'loaded' })
        case '/unload': assert.equal(init.method, 'POST'); loaded = false; return Response.json({ status: 'unloaded' })
        default: throw new Error(`Unexpected endpoint ${url}`)
      }
    },
  })
  assert.equal(await io.loaded('strata-qwen4'), false)
  await io.ensure('strata-qwen4', model)
  assert.equal(await io.loaded('strata-qwen4'), true)
  state = 'reading'
  assert.equal((await io.activity('strata-qwen4')).busy, true)
  state = 'idle'
  assert.equal((await io.activity('strata-qwen4')).busy, false)
  await io.unload('strata-qwen4')
  assert.equal(await io.released('strata-qwen4'), true)
})

test('a cold fused Strata launch reports loading and retries an exited launcher once', async () => {
  const backend = 'strata-qwen4-fused'
  const model = 'qwen4-35b-a3b-openuncensored-iq4-xs'
  const retry = deferred()
  let launches = 0
  let loaded = false
  const io = createBackendClients({
    pollIntervalMs: 1,
    strataFusedDirect: true,
    startStrata: async (launcher, direct) => {
      assert.match(launcher, /Start-Qwen4-Fused\.ps1$/)
      assert.equal(direct, true)
      launches += 1
      if (launches === 1) return { outcome: 'exit code 1', log: 'fixture.log', exited: Promise.resolve() }
      retry.resolve()
      return { outcome: null, log: 'fixture.log' }
    },
    fetchImpl: async url => {
      if (!loaded) throw new TypeError('fetch failed')
      assert.equal(new URL(url).pathname, '/health')
      return Response.json({ loaded, model, max_context: 262144 })
    },
  })

  const work = io.ensure(backend, model)
  await retry.promise
  const loading = summarizeBackendStatus(backend, await io.status(backend))
  assert.deepEqual(loading, { state: 'loading', model, unloaded: true })
  loaded = true
  assert.equal((await work).loaded, true)
  assert.equal(launches, 2)
})

test('two exited Strata launchers fail the request without waiting for the health deadline', { timeout: 1000 }, async () => {
  let launches = 0
  const io = createBackendClients({
    startStrata: async () => {
      launches += 1
      return { outcome: 'exit code 2', log: 'fixture.log', exited: Promise.resolve() }
    },
    fetchImpl: async () => { throw new TypeError('fetch failed') },
  })
  await assert.rejects(io.ensure('strata-qwen4-fused'), /Strata stopped before it was ready \(exit code 2\).*fixture\.log/)
  assert.equal(launches, 2)
  await assert.rejects(io.status('strata-qwen4-fused'), /fetch failed/)
})

test('the fused Strata provider unloads the original Strata GPU model before loading', async () => {
  const original = 'strata-qwen4'
  const fused = 'strata-qwen4-fused'
  const model = 'qwen4-35b-a3b-openuncensored-iq4-xs'
  const loaded = new Map([['18044', true], ['18049', false]])
  const changes = []
  const clients = createBackendClients({
    fetchImpl: async url => {
      const { port, pathname } = new URL(url)
      assert.ok(loaded.has(port))
      if (pathname === '/health') return Response.json({ loaded: loaded.get(port), model, max_context: 262144 })
      if (pathname === '/metrics') return Response.json({ live: { state: 'idle', queued: 0 } })
      if (pathname === '/unload' || pathname === '/load') {
        changes.push([port, pathname])
        loaded.set(port, pathname === '/load')
        return Response.json({ status: loaded.get(port) ? 'loaded' : 'unloaded' })
      }
      throw new Error(`Unexpected endpoint ${url}`)
    },
  })
  const gate = new BackendGate({ clients, aliases: { 'strata-qwen4-local': original, 'strata-qwen4-fused-local': fused } })
  gate.currentBackend = original
  const release = await gate.acquire('strata-qwen4-fused-local', model)
  assert.deepEqual(changes, [['18044', '/unload'], ['18049', '/load']])
  assert.equal(gate.currentBackend, fused)
  release()
})

test('the Lysios route drains IQ4 before launching its own fused server', async () => {
  const iq4 = 'qwen4-35b-a3b-openuncensored-iq4-xs'
  const lysios = 'qwen4-obliteratus-q4-k-m'
  const changes = []
  let launched = false
  let loaded = true
  let lysiosLoaded = false
  const clients = createBackendClients({
    startStrata: async (launcher, direct, port) => {
      assert.match(launcher, /Start-Qwen4-Lysios\.ps1$/)
      assert.equal(direct, true)
      assert.equal(port, 18050)
      assert.equal(loaded, false)
      launched = true
      changes.push('18050 launch')
    },
    fetchImpl: async url => {
      const { port, pathname } = new URL(url)
      if (port === '18050' && !launched) throw new TypeError('fetch failed')
      if (pathname === '/metrics') return Response.json({ live: { state: 'idle', queued: 0 } })
      if (pathname === '/unload' && port === '18049') {
        changes.push('18049 unload')
        loaded = false
      }
      if (pathname === '/load' && port === '18050') {
        changes.push('18050 load')
        lysiosLoaded = true
      }
      return Response.json(port === '18049' ? { loaded, model: iq4 } : { loaded: lysiosLoaded, model: lysios })
    },
  })
  const gate = new BackendGate({ clients })
  gate.currentBackend = 'strata-qwen4-fused'
  const release = await gate.acquire('strata-qwen4-lysios-local', lysios)
  assert.deepEqual(changes, ['18049 unload', '18050 launch', '18050 load'])
  assert.equal(gate.currentBackend, 'strata-qwen4-lysios')
  release()
})

test('switching to Lysios frees both the active and parked models before loading', async () => {
  const changes = []
  const io = clients({
    parkable: () => true,
    availableRamGb: async () => 60,
    parkedBackends: async () => ['hyperinkling'],
    unload: async (backend, mode) => changes.push([backend, mode]),
    ensure: async backend => changes.push([backend, 'load']),
  })
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'qwen'
  await gate.selectModel({ provider: 'strata-qwen4-lysios-local', model: 'qwen4-obliteratus-q4-k-m' })
  assert.deepEqual(changes, [
    ['qwen', 'full'], ['hyperinkling', 'full'], ['strata-qwen4-lysios', 'load'],
  ])
})

test('Lysios busy responses can be retried by stop-and-unload', async () => {
  const io = createBackendClients({
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:18050/unload')
      assert.equal(options.method, 'POST')
      return Response.json({ error: 'busy' }, { status: 409 })
    },
  })
  await assert.rejects(io.unload('strata-qwen4-lysios', 'full'), { code: 'busy' })
})

test('switching to HyperInkling unloads the old backend before starting it', async () => {
  const io = clients({ ensure: async backend => { io.calls.push(['ensure', backend]) } })
  const gate = new BackendGate({ clients: io })
  gate.currentBackend = 'maya'
  const release = await gate.acquire('hyperinkling-local')
  assert.deepEqual(io.calls, [['unload', 'maya'], ['ensure', 'hyperinkling']])
  assert.equal(gate.currentBackend, 'hyperinkling')
  release()
})

test('offline HyperInkling is treated as idle during bootstrap', async () => {
  const io = createBackendClients({ fetchImpl: async () => { throw new TypeError('fetch failed') } })
  assert.equal(await io.loaded('hyperinkling'), false)
})

test('offline Maya is treated as idle and can be started on demand', async () => {
  let started = false
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push([url, init.method ?? 'GET'])
    if (!started) throw new TypeError('fetch failed')
    return { ok: true, json: async () => ({ status: 'ok', unloaded: false }) }
  }
  const io = createBackendClients({
    fetchImpl,
    startMaya: async config => {
      assert.equal(config.python, 'python.exe')
      assert.equal(config.cwd, 'E:/Project-Maya')
      started = true
    },
    mayaPython: 'python.exe',
    mayaCwd: 'E:/Project-Maya',
    pollIntervalMs: 0,
  })

  assert.equal(await io.loaded('maya'), false)
  await io.ensure('maya')
  assert.equal(started, true)
  assert.equal(calls.filter(([url]) => url.endsWith('/health')).length, 3)
})

test('Maya reloads its model if the server is alive but the model was unloaded', async () => {
  let loaded = false
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push([url, init.method ?? 'GET'])
    if (url.endsWith('/health')) return { ok: true, json: async () => ({ status: 'ok', unloaded: !loaded }) }
    if (url.endsWith('/models/load')) {
      loaded = true
      return { ok: true, json: async () => ({ status: { value: 'loaded' } }) }
    }
    throw new Error(`unexpected URL ${url}`)
  }
  const io = createBackendClients({ fetchImpl })
  await io.ensure('maya')
  assert.equal(loaded, true)
  assert.deepEqual(calls.map(([url, method]) => [url.slice(url.lastIndexOf('/')), method]), [
    ['/health', 'GET'], ['/load', 'POST'], ['/health', 'GET'],
  ])
})

test('Qwen selection calls the router load endpoint and waits for backend readiness', async () => {
  let loaded = false
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push([url, init.method ?? 'GET'])
    if (url.endsWith('/status')) return {
      ok: true,
      json: async () => loaded
        ? { active_model: 'qwen3.8-27b', loading_model: null, engine_pid: 4242, last_error: null }
        : { active_model: null, loading_model: null, engine_pid: null, last_error: null },
    }
    if (url.endsWith('/load')) {
      assert.deepEqual(JSON.parse(init.body), { model: 'qwen3.8-27b' })
      loaded = true
      return { ok: true, json: async () => ({ ok: true, status: 'ready' }) }
    }
    throw new Error(`unexpected URL ${url}`)
  }
  const io = createBackendClients({ fetchImpl, pollIntervalMs: 0 })
  await io.ensure('qwen', 'qwen3.8-27b')
  assert.deepEqual(calls.map(([url, method]) => [url.slice(url.lastIndexOf('/')), method]), [
    ['/status', 'GET'], ['/load', 'POST'], ['/status', 'GET'],
  ])
})

test('stopping an already-offline Maya backend does not block model switching', async () => {
  const io = createBackendClients({ fetchImpl: async () => { throw new TypeError('fetch failed') } })
  assert.deepEqual(await io.unload('maya'), { status: 'stopped' })
})

test('HyperInkling starts on demand and wakes when the API is ready', async () => {
  let started = false
  let sleeping = true
  let warming = true
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push([url, init.method ?? 'GET'])
    if (!started) throw new TypeError('fetch failed')
    if (url.endsWith('/is_sleeping')) {
      if (warming) {
        warming = false
        return { ok: false, status: 503, json: async () => ({}) }
      }
      return { ok: true, json: async () => ({ is_sleeping: sleeping }) }
    }
    if (url.endsWith('/wake_up')) {
      sleeping = false
      return { ok: true, json: async () => ({ status: 'awake' }) }
    }
    throw new Error(`unexpected URL ${url}`)
  }
  const io = createBackendClients({
    fetchImpl,
    startService: async ({ distro, unit }) => {
      assert.equal(distro, 'Ubuntu')
      assert.equal(unit, 'hyperinkling.service')
      started = true
    },
    pollIntervalMs: 0,
  })
  await io.ensure('hyperinkling')
  assert.equal(sleeping, false)
  assert.deepEqual(calls.map(([url, method]) => [url.slice(url.lastIndexOf('/')), method]), [
    ['/is_sleeping', 'GET'], ['/is_sleeping', 'GET'], ['/is_sleeping', 'GET'],
    ['/wake_up', 'POST'], ['/is_sleeping', 'GET'],
  ])
})

test('HyperInkling level-1 sleep releases GPU weights and KV cache when switched away', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push([url, init.method ?? 'GET'])
    return { ok: true, json: async () => ({ status: 'sleeping' }) }
  }
  const io = createBackendClients({ fetchImpl })
  await io.unload('hyperinkling')
  assert.deepEqual(calls, [
    ['http://127.0.0.1:18023/sleep?level=1&mode=wait', 'POST'],
  ])
})

test('HyperInkling without sleep mode uses health and stops its WSL service on switch-away', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push([url, init.method ?? 'GET'])
    if (url.endsWith('/is_sleeping') || url.includes('/sleep?')) {
      return { ok: false, status: 404, json: async () => ({}) }
    }
    if (url.endsWith('/health')) return { ok: true, json: async () => ({ status: 'ok' }) }
    throw new Error(`unexpected URL ${url}`)
  }
  const stopped = []
  const io = createBackendClients({
    fetchImpl,
    stopService: async options => stopped.push(options),
  })

  assert.deepEqual(await io.status('hyperinkling'), { sleeping: false })
  assert.equal(await io.loaded('hyperinkling'), true)
  await io.ensure('hyperinkling')
  assert.deepEqual(await io.unload('hyperinkling'), { status: 'stopped' })
  assert.deepEqual(stopped, [{ distro: 'Ubuntu', unit: 'hyperinkling.service' }])
  assert.deepEqual(calls, [
    ['http://127.0.0.1:18023/is_sleeping', 'GET'],
    ['http://127.0.0.1:18023/health', 'GET'],
    ['http://127.0.0.1:18023/is_sleeping', 'GET'],
    ['http://127.0.0.1:18023/health', 'GET'],
    ['http://127.0.0.1:18023/is_sleeping', 'GET'],
    ['http://127.0.0.1:18023/health', 'GET'],
    ['http://127.0.0.1:18023/sleep?level=1&mode=wait', 'POST'],
  ])
})

test('Qwen rollback stale error does not block a healthy active checkpoint', async () => {
  const io = createBackendClients({
    fetchImpl: async url => {
      assert.ok(url.endsWith('/status'), 'healthy rollback must not reload the model')
      return { ok: true, json: async () => ({ active_model: 'qwen3.8-27b', engine_pid: 42, loading_model: null, last_error: 'older OrcaRouter load failed' }) }
    },
  })
  await io.ensure('qwen', 'qwen3.8-27b')
})
