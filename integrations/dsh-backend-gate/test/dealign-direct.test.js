import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BACKENDS, BackendGate, createBackendClients } from '../lib/index.js'

test('the direct Dealign provider cold-starts and loads its own Strata listener', async () => {
  const backend = BACKENDS['strata-qwen4-dealign-local']
  const model = 'qwen4-dealign-q4-k-m'
  assert.equal(backend, 'strata-qwen4-dealign')
  let listening = false
  let loaded = false
  let previousLoaded = true
  const requests = []
  const clients = createBackendClients({
    pollIntervalMs: 1,
    async startStrata(launcher, direct, port) {
      assert.match(launcher, /Start-Qwen4-Dealign\.ps1$/)
      assert.equal(direct, true)
      assert.equal(port, 18060)
      assert.equal(previousLoaded, false)
      listening = true
    },
    async fetchImpl(url, options) {
      const target = new URL(url)
      if (target.port === '18049') {
        if (target.pathname === '/metrics') return Response.json({ live: { state: 'idle', queued: 0 } })
        if (target.pathname === '/unload') previousLoaded = false
        return Response.json({ status: 'ok', loaded: previousLoaded })
      }
      assert.equal(target.origin, 'http://127.0.0.1:18060')
      requests.push(target.pathname)
      if (!listening) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      if (target.pathname === '/load') {
        assert.equal(options.method, 'POST')
        loaded = true
      } else assert.equal(target.pathname, '/health')
      return Response.json({ status: 'ok', loaded, model })
    },
  })
  const gate = new BackendGate({ clients })
  gate.currentBackend = 'strata-qwen4-fused'
  const release = await gate.acquire('strata-qwen4-dealign-local', model)
  try {
    assert.equal(gate.currentBackend, backend)
    assert.equal(loaded, true)
    assert.equal(requests.filter(path => path === '/load').length, 1)
  } finally { release() }
})
