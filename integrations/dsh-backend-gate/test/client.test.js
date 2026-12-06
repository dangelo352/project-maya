import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { canStopForSwitch, gpuModelView, statusUrl, observedSnapshot, prefillView, showSessionStatus } from '../client-src.js'

test('registers the package root so DSH includes the browser module', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const manifest = new URL('../' + pkg.dsh.bundle.patch, import.meta.url)
  const registrations = [...readFileSync(manifest, 'utf8').matchAll(/^\s+name:\s+['"]?([^'"\s]+)['"]?\s*$/gm)]
  assert.deepEqual(registrations.map(match => match[1]), [pkg.name])
  assert.ok(pkg.dsh.client.inject.length > 0)
  for (const entry of ['.', './client']) {
    assert.ok(readFileSync(new URL('../' + pkg.exports[entry], import.meta.url)).length > 0)
  }
})

test('GPU status shows resident weights even when DSH has selected a different backend', () => {
  const fused = { backend: 'strata-qwen4-fused', state: 'ready', model: 'qwen4-35b-a3b-openuncensored-iq4-xs' }
  const snapshot = { currentBackend: 'qwen', backends: [fused, { backend: 'qwen', state: 'parked', model: 'qwen3.8' }] }
  assert.equal(gpuModelView(snapshot).label, 'On GPU · Qwen 4 35B OpenUncensored IQ4_XS')
  snapshot.backends[1].state = 'loading'
  assert.match(gpuModelView(snapshot).label, /Loading qwen3\.8$/)
  fused.state = 'unloaded'
  assert.equal(gpuModelView(snapshot).label, 'Loading on GPU · qwen3.8')
  snapshot.backends[1].state = 'parked'
  assert.equal(gpuModelView(snapshot).label, 'No DSH model on GPU')
  snapshot.backends[1].state = 'unknown'
  assert.equal(gpuModelView(snapshot).state, 'unavailable')
  assert.equal(gpuModelView(null).state, 'unavailable')
  assert.equal(gpuModelView(undefined).state, 'checking')
})

test('an idle chat does not show another chat loading a model', () => {
  const shared = observedSnapshot({
    sessionId: 'different', phase: 'loading', backendStatus: { state: 'loading' },
  }, 'open', null)
  assert.equal(showSessionStatus(shared, 'open', false), false)
  assert.equal(showSessionStatus(shared, 'open', true), true)
  assert.equal(showSessionStatus({ sessionId: 'open', phase: 'unloading' }, 'open', false), true)
})

test('client status polling stays scoped to the composer session', () => {
  assert.equal(statusUrl('session / one'), '/api/dsh-model-switch-status?sessionId=session%20%2F%20one')
})

test('interrupt is offered only for the matching session while active work blocks a switch', () => {
  const status = {
    sessionId: 'selected-session',
    phase: 'waiting-for-active-request',
    blockingSessionIds: ['running-session'],
  }
  assert.equal(canStopForSwitch(status, 'selected-session'), true)
  assert.equal(canStopForSwitch(status, 'other-session'), false)
  assert.equal(canStopForSwitch({ ...status, phase: 'loading' }, 'selected-session'), false)
  assert.equal(canStopForSwitch({ ...status, blockingSessionIds: [] }, 'selected-session'), false)
})


test('shared fallback retains backend activity but never copies another session controls', () => {
  const backendStatus = { state: 'ready', activity: { state: 'reading', prompt_read: 25, prompt_total: 100, prefill_tok_s_mean: 5 } }
  const observed = observedSnapshot({ sessionId: 'other', backend: 'maya', model: 'Inkling', backendStatus,
    phase: 'waiting-for-active-request', blockingSessionIds: ['other'], error: 'private session error' }, 'current', null, 100)
  assert.equal(observed.backendStatus, backendStatus)
  assert.equal(observed.sessionId, 'current')
  assert.equal(observed.observed, true)
  assert.equal(observed.backend, 'maya')
  assert.equal(observed.model, 'Inkling')
  assert.equal(observed.phase, 'serving')
  assert.equal(observed.blockingSessionIds, undefined)
  assert.equal(observed.error, undefined)
  assert.equal(canStopForSwitch(observed, 'current'), false)
  assert.match(prefillView(observed).title, /shared across sessions/)
})

test('matching status is preserved and missing observations never invent progress', () => {
  const data = { sessionId: 'current', phase: 'loading' }
  assert.equal(observedSnapshot(data, 'current', null), data)
  const empty = observedSnapshot(null, 'current', { state: 'unavailable' }, 100)
  assert.equal(empty.phase, 'status-unavailable')
  assert.equal(prefillView(empty), null)
})


test('shared fallback does not label an unloaded or failed backend as serving', () => {
  for (const state of ['unloaded', 'parked', 'sleeping', 'error']) {
    const view = observedSnapshot({ sessionId: 'other', backendStatus: { state } }, 'current', { state: 'live', tps: 99 })
    assert.equal(view.phase, 'status-unavailable')
    assert.equal(view.backendStatus.state, state)
  }
  assert.equal(observedSnapshot({ sessionId: 'other', backendStatus: { state: 'loading' } }, 'current', null).phase, 'loading')
})
