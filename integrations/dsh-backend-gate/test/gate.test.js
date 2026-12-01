import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BackendGate, BACKENDS, apply, createBackendClients, createSwitchStatusHandler,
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

test('unknown bootstrap probes both endpoints and unloads loaded non-target', async () => {
  const io = clients({
    loaded: async backend => { io.calls.push(['status', backend]); return backend === 'maya' },
  })
  const gate = new BackendGate({ clients: io })
  const release = await gate.acquire('hyperqwen-local')
  assert.deepEqual(io.calls, [
    ['status', 'maya'], ['status', 'qwen'], ['status', 'hyperinkling'], ['unload', 'maya'],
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
  assert.deepEqual(io.calls, [['status', 'maya'], ['status', 'qwen'], ['status', 'hyperinkling']])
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
  assert.deepEqual(io.calls, [['status', 'maya'], ['status', 'qwen'], ['status', 'hyperinkling']])

  releaseMaya()
  const releaseQwen = await qwenRequest
  assert.deepEqual(io.calls, [
    ['status', 'maya'], ['status', 'qwen'], ['status', 'hyperinkling'], ['unload', 'maya'],
  ])
  assert.equal(gate.currentBackend, 'qwen')
  releaseQwen()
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
