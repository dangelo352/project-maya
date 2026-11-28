import test from 'node:test'
import assert from 'node:assert/strict'
import { BackendGate } from '../lib/index.js'
import { installModelFamily } from '../lib/model-family.js'

const maya = { provider: 'maya-local', model: 'inkling-2-mini' }
const qwen = { provider: 'hyperqwen-local', model: 'qwen3.8-27b' }

function agent(id, route, effects, parentSession, status = 'running') {
  return {
    id, status,
    session: { id, header: { parentSession, origin: parentSession ? 'subagent' : undefined },
      requestHeader: () => ({ config: maya }) },
    model: { current: () => route, select: next => { route = next; effects.push([id, 'select']) } },
    cancel: (_, options) => { assert.equal(options.keepInbox, true); effects.push([id, 'cancel']) },
    followup: item => { assert.equal(item.source.kind, 'local-model-switch'); effects.push([id, 'resume']) },
  }
}

function fixture() {
  const effects = []
  const root = agent('root', qwen, effects)
  const child = agent('child', maya, effects, 'root')
  const nested = agent('nested', maya, effects, 'child', 'idle')
  const separate = agent('separate', maya, effects)
  const remote = agent('remote', { provider: 'cloud', model: 'test' }, effects, 'root')
  const group = new Map([root, child, nested, separate, remote].map(a => [a.id, a]))
  const hooks = new Map()
  const gate = new BackendGate({ clients: { ensure: async () => {}, loaded: async () => false } })
  function add(a) { group.set(a.id, a) }
  installModelFamily({ inject: (_, fn) => fn({ agents: { get: id => group.get(id), list: () => [...group.values()] },
    on: (event, handler) => hooks.set(event, handler) }) }, gate)
  return { root, child, nested, separate, remote, gate, effects, add, hooks }
}

test('a cutover updates attached descendants before interruption and preserves unrelated routes', () => {
  const f = fixture()
  f.hooks.get('session/event')(f.root.session, { type: 'model/selection', data: qwen })
  assert.deepEqual(f.child.model.current(), qwen)
  assert.deepEqual(f.nested.model.current(), qwen)
  assert.deepEqual(f.separate.model.current(), maya)
  assert.equal(f.remote.model.current().provider, 'cloud')
  assert.deepEqual(f.effects, [
    ['child', 'select'], ['nested', 'select'], ['root', 'cancel'], ['child', 'cancel'], ['root', 'resume'], ['child', 'resume'],
  ])
})

test('an old child request already waiting for the GPU cannot switch it back', async () => {
  const f = fixture()
  // The root is still on Maya until a selection is published below.
  f.root.model.current = () => maya
  f.gate.currentBackend = 'qwen'
  const release = await f.gate.acquire(qwen.provider, 'separate', qwen.model)
  const request = assert.rejects(f.gate.acquire(maya.provider, 'child', maya.model), /superseded/)
  f.hooks.get('session/event')(f.root.session, { type: 'model/selection', data: qwen })
  await request
  assert.equal(f.gate.currentBackend, 'qwen')
  const fresh = await f.gate.acquire(qwen.provider, 'child', qwen.model)
  fresh()
  release()
})

test('cold attached child adopts parent route and same-backend summary routes still work', () => {
  const f = fixture()
  const cold = agent('cold', maya, f.effects, 'root', 'idle')
  f.add(cold)
  f.hooks.get('agent/created')({ agent: cold })
  assert.deepEqual(cold.model.current(), qwen)
  assert.doesNotThrow(() => f.gate.checkRoute('hyperqwen-local-compact', 'cold', 'qwen3.8-27b'))
  assert.throws(() => f.gate.checkRoute('maya-local-compact', 'cold', 'inkling-2-mini'), /superseded/)
})
