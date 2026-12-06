import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { createHermesBridge } from '../lib/hermes-bridge.js'

const key = 'local-fixture-credential-that-is-not-used-in-production'
const fused = 'strata-qwen4-fused-local'
const qwen = 'hyperqwen-local'
const fusedModel = 'qwen4-35b-a3b-openuncensored-iq4-xs'
const qwenModel = 'qwen3.8-27b'

test('following DSH keeps the selected route through unload and uses the Qwen 4 cold default', async t => {
  let snapshot
  const acquired = []
  const gate = {
    localStatusSnapshot: async () => snapshot,
    backendFor: provider => provider,
    acquire: async (provider, _session, model) => {
      acquired.push({ provider, model })
      return () => {}
    },
  }
  const server = createHermesBridge(gate, key, {
    fallbackProvider: fused,
    fetchImpl: async (url, options) => {
      assert.equal(url, 'http://127.0.0.1:18049/v1/chat/completions')
      assert.equal(JSON.parse(options.body).model, fusedModel)
      return Response.json({ model: fusedModel })
    },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}/dsh-current/v1`
  const headers = { Authorization: `Bearer ${key}` }
  const active = async () => (await fetch(base + '/active', { headers })).json()

  snapshot = {
    currentBackend: 'strata-qwen4-fused',
    backends: [{ backend: 'strata-qwen4-fused', state: 'unloaded', model: fusedModel },
      { backend: 'qwen', state: 'ready', model: qwenModel }],
  }
  assert.deepEqual(await active(), { provider: fused, model: fusedModel })

  snapshot.currentBackend = null
  snapshot.backends[1].state = 'loading'
  assert.deepEqual(await active(), { provider: fused, model: fusedModel })
  const reply = await fetch(base + '/chat/completions', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'dsh-current', messages: [{ role: 'user', content: 'hello' }] }),
  })
  assert.equal(reply.headers.get('x-dsh-served-model'), fusedModel)
  assert.equal((await reply.json()).model, fusedModel)
  assert.deepEqual(acquired, [{ provider: fused, model: fusedModel }])

  snapshot.currentBackend = 'qwen'
  snapshot.backends[1].state = 'ready'
  assert.deepEqual(await active(), { provider: qwen, model: qwenModel })
})
