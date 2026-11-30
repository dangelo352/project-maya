import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { openSync, closeSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createMayaPrefetch } from './maya-prefetch.js'

export const AI4_MODEL = 'jake-ai4-24dense'
export const AI4_URL = 'http://127.0.0.1:18027'

export function createJakeAI4({ config, fetchImpl, python, pollIntervalMs, startTimeoutMs }) {
  const prefetch = createMayaPrefetch({
    python, cwd: config?.dataDir, config: config?.model, enabled: Boolean(config), singleGGUF: true,
  })
  let child
  let exited
  let ready = false
  const model = AI4_MODEL

  async function probe(timeoutMs) {
    try {
      return await fetchImpl(AI4_URL + '/health', { signal: AbortSignal.timeout(timeoutMs) })
    } catch (error) {
      if (error?.cause?.code === 'ECONNREFUSED') return null
      throw error
    }
  }

  async function status(timeoutMs = 1500) {
    if (!config) return { state: 'unloaded', model }
    if (child && !ready) return { state: 'loading', model }
    const response = await probe(timeoutMs)
    if (response?.ok) return { state: 'ready', model }
    if (response?.status === 503) return { state: 'loading', model }
    if (response) throw new Error('AI4 health returned HTTP ' + response.status)
    return { state: 'unloaded', model, checkpointCache: prefetch.state }
  }

  async function stop(mode = 'full') {
    prefetch.stop()
    if (child) {
      child.kill()
      await exited
    }
    if (config && await probe(1500)) throw new Error('AI4 port is still occupied by another process.')
    if (mode === 'normal') prefetch.start()
    return { status: 'unloaded' }
  }

  return {
    status,
    stop,
    stopPrefetch: prefetch.stop,
    async activity(timeoutMs) {
      if (!child || !ready) return { busy: (await status(timeoutMs)).state !== 'unloaded' }
      const response = await fetchImpl(AI4_URL + '/metrics', { signal: AbortSignal.timeout(timeoutMs) })
      if (!response.ok) throw new Error('AI4 metrics are unavailable.')
      const metrics = await response.text()
      const processing = /^llamacpp:requests_processing\s+(\d+)(?:\.0+)?[ \t]*\r?$/m.exec(metrics)
      const deferred = /^llamacpp:requests_deferred\s+(\d+)(?:\.0+)?[ \t]*\r?$/m.exec(metrics)
      if (!processing || !deferred) throw new Error('AI4 activity metrics are incomplete.')
      return { busy: Number(processing[1]) + Number(deferred[1]) > 0 }
    },
    async ensure() {
      if (!config) throw new Error('Configure the Jake AI4 executable and GGUF path in the DSH profile.')
      if (child && ready && (await status()).state === 'ready') return
      if (await probe(1500)) throw new Error('AI4 port 18027 is occupied by a process outside the DSH switcher.')
      prefetch.stop()
      mkdirSync(config.dataDir, { recursive: true })
      const log = openSync(join(config.dataDir, 'server.log'), 'a')
      try {
        child = spawn(config.exe, [
          '--preset', '24dense', '-m', config.model, '--host', '127.0.0.1',
          '--port', '18027', '--alias', model, '--metrics', '--no-cache-disk',
        ], { cwd: config.dataDir, stdio: ['ignore', log, log], windowsHide: true })
      } finally {
        closeSync(log)
      }
      const started = child
      exited = new Promise(resolve => started.once('close', () => {
        if (child === started) {
          child = undefined
          ready = false
        }
        resolve()
      }))
      try {
        await once(started, 'spawn')
        const deadline = Date.now() + startTimeoutMs
        while (child === started && Date.now() < deadline) {
          if ((await probe(1500))?.ok) {
            const response = await fetchImpl(AI4_URL + '/v1/models', { signal: AbortSignal.timeout(1500) })
            if (!response.ok || !(await response.json()).data?.some(row => row.id === model))
              throw new Error('Unexpected model on the AI4 port.')
            ready = true
            return
          }
          await delay(pollIntervalMs)
        }
        throw new Error('AI4 did not become ready. See ' + join(config.dataDir, 'server.log'))
      } catch (error) {
        if (child === started) started.kill()
        await exited
        throw error
      }
    },
    dispose() {
      prefetch.stop()
      child?.kill()
    },
  }
}
