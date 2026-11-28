import test from 'node:test'
import assert from 'node:assert/strict'
import { createKVModeHandler } from '../kv-mode.js'
const req = (mode, headers = {}) => new Request('https://desktop.ts.net/api/maya-kv-mode', {
  method: 'POST', headers: { host: 'desktop.ts.net', origin: 'https://desktop.ts.net', 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ mode }),
})
const metrics = async () => Response.json({ engine: { elastic_kv: 1, max_context: 200704 } })
test('KV status reports the actual engine mode and unchanged capacity', async () => {
  const handle = createKVModeHandler({ fetchImpl: metrics })
  const result = await handle(new Request('http://dsh/api/maya-kv-mode'))
  assert.deepEqual(await result.json(), { mode: 'adaptive', loaded: true, context: 200704, operation: null })
})
test('unloaded Maya reports the saved next-load mode without starting any model', async () => {
  const handle = createKVModeHandler({ requestedMode: () => 'standard', fetchImpl: async url => String(url).endsWith('/health')
    ? Response.json({ unloaded: true }) : metrics() })
  const result = await (await handle(new Request('http://dsh/api/maya-kv-mode'))).json()
  assert.equal(result.mode, 'standard')
  assert.equal(result.loaded, false)
})
test('KV switches reject cross-origin requests and non-enumerated arguments', async () => {
  let runs = 0
  const handle = createKVModeHandler({ runSwitch: () => { runs++ } })
  assert.equal((await handle(req('adaptive', { origin: 'https://other.test' }))).status, 403)
  assert.equal((await handle(req('adaptive', { 'sec-fetch-site': 'cross-site' }))).status, 403)
  assert.equal((await handle(req('adaptive; arbitrary command'))).status, 400)
  assert.equal(runs, 0)
})
test('a switch continues asynchronously, deduplicates requests, and exposes real phases', async () => {
  let finish, progress, count = 0
  const handle = createKVModeHandler({ fetchImpl: metrics, runSwitch: (mode, onProgress) => {
    assert.equal(mode, 'standard'); count++; progress = onProgress
    return new Promise(resolve => { finish = resolve })
  } })
  assert.equal((await handle(req('standard'))).status, 202)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await handle(req('standard'))).status, 202)
  assert.equal((await handle(req('adaptive'))).status, 409)
  assert.equal(count, 1)
  progress('loading')
  assert.equal((await (await handle(new Request('http://dsh/api/maya-kv-mode'))).json()).operation.phase, 'loading')
  finish(); await new Promise(resolve => setImmediate(resolve))
  assert.equal((await (await handle(new Request('http://dsh/api/maya-kv-mode'))).json()).operation.phase, 'ready')
})
test('switch errors remain visible and allow a retry', async () => {
  let calls = 0
  const handle = createKVModeHandler({ fetchImpl: metrics, runSwitch: async () => { if (++calls === 1) throw new Error('Maya stayed busy') } })
  await handle(req('standard')); await new Promise(resolve => setImmediate(resolve))
  const data = await (await handle(new Request('http://dsh/api/maya-kv-mode'))).json()
  assert.equal(data.operation.phase, 'failed')
  assert.equal(data.operation.error, 'Maya stayed busy')
  assert.equal((await handle(req('standard'))).status, 202)
})
