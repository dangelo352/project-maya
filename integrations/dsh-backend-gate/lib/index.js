/** DSH 0.2.2-rc.5 llm/stream gate for the local GPU model servers. */

import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, openSync, readFileSync } from 'node:fs'
import { freemem, homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createHermesBridge } from './hermes-bridge.js?dsh-follow-active=2'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createLocalModelHandler, LOCAL_MODEL_ROUTE } from './local-model-control.js?strata-unload=20261205'
import { AI4_URL, createJakeAI4 } from './jake-ai4.js'
import { createMayaPrefetch } from './maya-prefetch.js'
import { installModelFamily } from './model-family.js?release=20261128'
import { createSlotPrefillObserver, readVllmPrefill } from './prefill-progress.js'
import { STRATA_ENDPOINTS, STRATA_URLS } from './strata-endpoints.js'

const execFileAsync = promisify(execFile)

export const name = 'maya-backend-gate'

// A model is parked in system RAM on a switch only when at least this many GiB are free; otherwise it is fully
// unloaded. The biggest resident weights here are ~22 GiB, so this leaves room for one parked model plus a margin.
const PARK_MIN_FREE_GB = 30
export const inject = ['llm', 'connection']

export const BACKENDS = Object.freeze({
  'maya-local': 'maya',
  'maya-local-compact': 'maya',
  'hyperqwen-local': 'qwen',
  'hyperqwen-local-compact': 'qwen',
  'hyperinkling-local': 'hyperinkling',
  'hyperinkling-local-compact': 'hyperinkling',
  'strata-qwen4-local': 'strata-qwen4',
  'strata-qwen4-fused-local': 'strata-qwen4-fused',
  'strata-qwen4-lysios-local': 'strata-qwen4-lysios',
  'strata-qwen4-dealign-local': 'strata-qwen4-dealign',
  'jake-ai4-local': 'jake-ai4',
  'jake-ai4-local-compact': 'jake-ai4',
  // The Qwen QoL adapter registers this provider by default. Keep it behind
  // the same single-GPU handoff as the profile's named HyperQwen routes.
  qwen38: 'qwen',
})

export const BACKEND_URLS = Object.freeze({
  maya: 'http://127.0.0.1:18022',
  qwen: 'http://127.0.0.1:18021',
  hyperinkling: 'http://127.0.0.1:18023',
  ...STRATA_URLS,
  'jake-ai4': AI4_URL,
})
export const SWITCH_STATUS_ROUTE = '/api/dsh-model-switch-status'

const isStrataBackend = backend => Object.hasOwn(STRATA_ENDPOINTS, backend)

// Qwen may spend STOP_TIMEOUT_S terminating the CUDA process before replying.
const DEFAULT_TIMEOUT_MS = 310_000

async function requestJson(fetchImpl, url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const response = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const detail = body?.error?.message ?? body?.error ?? `HTTP ${response.status}`
    throw Object.assign(new Error(`${url} failed: ${detail}`), { status: response.status })
  }
  return body
}

function isMayaLoaded(status) {
  return status?.status === 'ok' && status?.unloaded !== true
}

function isQwenLoaded(status) {
  return Boolean(status?.engine_pid || status?.loading_model || status?.active_model)
}

function isConnectionError(error) {
  return error instanceof TypeError && /fetch failed|failed to fetch/i.test(error.message)
}

function isTransientHttpError(error) {
  return error instanceof Error && /HTTP 5\d\d\b/.test(error.message)
}

async function startHyperInklingService({ distro, unit }) {
  if (process.platform !== 'win32') {
    throw new Error('automatic HyperInkling startup is configured for Windows + WSL only')
  }
  await execFileAsync('wsl.exe', ['-d', distro, '-u', 'root', '--', 'systemctl', 'start', unit], {
    timeout: 60_000,
    windowsHide: true,
  })
}

async function stopHyperInklingService({ distro, unit }) {
  if (process.platform !== 'win32') {
    throw new Error('automatic HyperInkling shutdown is configured for Windows + WSL only')
  }
  await execFileAsync('wsl.exe', ['-d', distro, '-u', 'root', '--', 'systemctl', 'stop', unit], {
    timeout: 120_000,
    windowsHide: true,
  })
}

function startMayaProcess({ python, cwd, config, host, port }) {
  if (process.platform !== 'win32') {
    throw new Error('automatic Maya startup is configured for this Windows installation')
  }
  const child = spawn(python, [
    '-u', 'serve/server.py', '--engine', 'maya', '--config', config,
    '--host', host, '--port', String(port),
  ], { cwd, detached: true, stdio: 'ignore', windowsHide: true })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

function startStrataProcess(launcher, direct = false, port = 18049) {
  const cwd = dirname(launcher)
  const installedPwsh = process.env.ProgramFiles && join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')
  const pwsh = installedPwsh && existsSync(installedPwsh) ? installedPwsh : 'pwsh.exe'
  const exe = direct ? join(cwd, 'win-venv', 'Scripts', 'python.exe') : pwsh
  const args = direct ? [
    '-u', resolve(cwd, '..', 'Strata', 'terminal', 'serve', 'server.py'), '--engine', 'strata',
    '--config', join(cwd, `fused-${port}.json`), '--host', '127.0.0.1', '--port', String(port), '--no-api-key', '--lazy',
  ] : ['-NoProfile', '-NonInteractive', '-File', launcher]
  const log = basename(launcher, '.ps1') + '.dsh-startup.log'
  const logPath = join(cwd, log)
  const note = message => {
    try { appendFileSync(logPath, `[${new Date().toISOString()}] ${message}\n`) }
    catch { /* A startup diagnostic cannot change the request outcome. */ }
  }
  note(`Starting ${basename(exe)}`)
  const fd = openSync(logPath, 'a')
  let child
  try {
    child = spawn(exe, args, {
      cwd, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
    })
  } finally {
    closeSync(fd)
  }
  const launch = { log, outcome: null }
  launch.exited = new Promise(resolveExit => {
    child.once('exit', (code, signal) => {
      launch.outcome = signal || `exit code ${code}`
      note(`Launcher ended with ${launch.outcome}`)
      resolveExit()
    })
  })
  return new Promise((resolveStart, reject) => {
    child.once('error', error => { note(`Launch failed: ${error.message}`); reject(error) })
    child.once('spawn', () => {
      child.unref()
      resolveStart(launch)
    })
  })
}

export function createBackendClients({
  fetchImpl = globalThis.fetch,
  urls = BACKEND_URLS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  startTimeoutMs = 900_000,
  loadTimeoutMs = 900_000,
  qwenModel = 'qwen3.8-27b',
  qwenModelAliases = {
    'qwen3.8-27b-mtp': 'qwen3.8-27b',
    'qwen3.8-27b-davidau': 'qwen3.8-27b',
    'qwen3.8-27b-davidau-mtp-long': 'qwen3.8-27b',
    'qwen3.8-27b-ektome': 'qwen3.8-27b',
  },
  startService = startHyperInklingService,
  stopService = stopHyperInklingService,
  distro = 'Ubuntu',
  serviceUnit = 'hyperinkling.service',
  startMaya = startMayaProcess,
  mayaPython = 'E:\\Project-Maya\\.venv\\Scripts\\python.exe',
  mayaCwd = 'E:\\Project-Maya',
  mayaConfig = 'build/maya-dsh-200k.json',
  mayaHost = '127.0.0.1',
  mayaPort = 18022,
  mayaPrefetch = true,
  startStrata = startStrataProcess,
  strataStartTimeoutMs = 120_000,
  strataLoadTimeoutMs = 180_000,
  strataFusedDirect = false,
  strataLauncher = 'C:\\AI\\Qwen4\\StrataRuntime\\Start-Qwen4.ps1',
  strataFusedLauncher = 'C:\\AI\\Qwen4\\StrataRuntime\\Start-Qwen4-Fused.ps1',
  strataLysiosLauncher = 'C:\\AI\\Qwen4\\StrataRuntime\\Start-Qwen4-Lysios.ps1',
  strataDealignLauncher = 'C:\\AI\\Qwen4\\StrataRuntime\\Start-Qwen4-Dealign.ps1',
  jakeAI4,
  pollIntervalMs = 2_000,
  qwenMetricsUrl = 'http://127.0.0.1:18020/metrics',
  qwenQueueUrl = 'http://127.0.0.1:18026/priority/queue',
} = {}) {
  const prefetch = createMayaPrefetch({ python: mayaPython, cwd: mayaCwd, config: mayaConfig, enabled: mayaPrefetch })
  const ai4 = createJakeAI4({ config: jakeAI4, fetchImpl, python: mayaPython, pollIntervalMs, startTimeoutMs })
  const strataLaunches = new Map()
  const strataLoading = new Map()
  const launchers = {
    'strata-qwen4': strataLauncher,
    'strata-qwen4-fused': strataFusedLauncher,
    'strata-qwen4-lysios': strataLysiosLauncher,
    'strata-qwen4-dealign': strataDealignLauncher,
  }

  async function reachableStrata(backend, timeoutMs = 5000) {
    try {
      return await strataHealth(backend, timeoutMs)
    } catch (error) {
      if (!isConnectionError(error)) throw error
      return null
    }
  }

  async function waitForStrata(backend) {
    const launcher = launchers[backend]
    const { port, direct, requiresDirect } = STRATA_ENDPOINTS[backend]
    const launchDirect = Boolean(requiresDirect || (direct && strataFusedDirect))
    const deadline = Date.now() + strataStartTimeoutMs
    let failure
    for (let attempt = 0; attempt < 2 && Date.now() < deadline; ++attempt) {
      const ready = await reachableStrata(backend)
      if (ready) return ready
      let launch = strataLaunches.get(backend)
      if (!launch || launch.outcome) {
        try {
          launch = await startStrata(launcher, launchDirect, port)
          if (launch) strataLaunches.set(backend, launch)
        } catch (error) {
          failure = new Error(`Could not start Strata: ${error.message}`, { cause: error })
          continue
        }
      }
      while (Date.now() < deadline) {
        const health = await reachableStrata(backend, Math.max(1, Math.min(5000, deadline - Date.now())))
        if (health) return health
        if (launch?.outcome) {
          failure = new Error(`Strata stopped before it was ready (${launch.outcome}). See ${launch.log}.`)
          break
        }
        const remaining = Math.max(0, deadline - Date.now())
        await Promise.race([launch?.exited, delay(Math.min(pollIntervalMs, 250, remaining))].filter(Boolean))
      }
      if (!launch?.outcome) {
        throw new Error(`Strata did not become ready within ${Math.ceil(strataStartTimeoutMs / 1000)} seconds.`
          + (launch?.log ? ` See ${launch.log}.` : ''))
      }
    }
    throw failure ?? new Error('Strata did not become ready.')
  }
  async function hyperinklingState(requestTimeoutMs = timeoutMs) {
    try {
      const status = await requestJson(fetchImpl, `${urls.hyperinkling}/is_sleeping`, {}, requestTimeoutMs)
      if (typeof status?.is_sleeping !== 'boolean') {
        throw new Error('HyperInkling /is_sleeping returned no boolean is_sleeping field')
      }
      return { sleeping: status.is_sleeping }
    } catch (error) {
      // The lean profile disables vLLM sleep mode because its cuMem allocator
      // failed during WSL startup. A successful health probe is the loaded
      // state; switching away stops the service to release the single GPU.
      if (!/HTTP 404\b/.test(error.message)) throw error
      await requestJson(fetchImpl, `${urls.hyperinkling}/health`, {}, requestTimeoutMs)
      return { sleeping: false }
    }
  }

  async function waitForHyperInkling() {
    const deadline = Date.now() + startTimeoutMs
    let lastError
    while (Date.now() < deadline) {
      try {
        return (await hyperinklingState()).sleeping
      } catch (error) {
        if (!isConnectionError(error) && !isTransientHttpError(error)) throw error
        lastError = error
      }
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
    }
    throw new Error(`HyperInkling did not become ready within ${startTimeoutMs} ms${lastError ? `: ${lastError.message}` : ''}`)
  }

  async function waitForMaya() {
    const deadline = Date.now() + startTimeoutMs
    let lastError
    while (Date.now() < deadline) {
      try {
        const health = await requestJson(fetchImpl, `${urls.maya}/health`, {}, timeoutMs)
        if (health?.status === 'ok' && health?.unloaded !== true) return health
      } catch (error) {
        if (!isConnectionError(error) && !isTransientHttpError(error)) throw error
        lastError = error
      }
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
    }
    throw new Error(`Maya did not become ready within ${startTimeoutMs} ms${lastError ? `: ${lastError.message}` : ''}`)
  }

  async function waitForQwen() {
    const deadline = Date.now() + startTimeoutMs
    let lastError
    let sawLoading = false
    while (Date.now() < deadline) {
      try {
        const status = await requestJson(fetchImpl, `${urls.qwen}/status`, {}, Math.min(timeoutMs, 5_000))
        if (status?.loading_model) {
          sawLoading = true
          await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
          continue
        }
        // last_error may describe a failed switch followed by successful rollback.
        // The requested /load operation reports current failures; do not let a
        // historical error block a healthy active model or prevent a retry.
        return status
      } catch (error) {
        if (isConnectionError(error) && !sawLoading) throw new Error(`Qwen router is offline: ${error.message}`)
        if (!isConnectionError(error) && !isTransientHttpError(error)) throw error
        lastError = error
      }
      await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
    }
    throw new Error(`Qwen did not finish loading within ${startTimeoutMs} ms${lastError ? `: ${lastError.message}` : ''}`)
  }

  const observeAI4Prefill = createSlotPrefillObserver()
  const strataHealth = (backend, timeout) => requestJson(fetchImpl, `${urls[backend]}/health`, {}, timeout)
  const strataLive = async (backend, timeout) => (await requestJson(fetchImpl, `${urls[backend]}/metrics`, {}, timeout)).live
  return {
    stopMayaPrefetch: prefetch.stop,
    // Only these two park their weights in RAM (Qwen's router sleep, HyperInkling's vLLM sleep). Maya and AI4 stop.
    parkable(backend) { return backend === 'qwen' || backend === 'hyperinkling' },
    async availableRamGb() {
      const host = freemem() / 1073741824
      // Parked weights live inside the WSL VM, which already holds its memory (mostly reclaimable file cache), so WSL's
      // MemAvailable is the budget. Windows' free figure excludes the VM and would wrongly refuse; keep it only as a floor.
      try {
        const { stdout } = await execFileAsync('wsl.exe', ['-e', 'cat', '/proc/meminfo'], { windowsHide: true, timeout: 10000 })
        const match = /MemAvailable:\s+(\d+)\s+kB/.exec(String(stdout).replace(/\0/g, ''))
        if (match) return host < 2 ? 0 : Number(match[1]) / 1048576
      } catch { /* fall back to host free RAM */ }
      return host
    },
    async parkedBackends() {
      const parked = []
      try { if ((await this.status('qwen', 5000))?.parked_model) parked.push('qwen') } catch { /* unreachable: not parked */ }
      try { if ((await hyperinklingState(5000)).sleeping) parked.push('hyperinkling') } catch { /* unreachable: not parked */ }
      return parked
    },
    async prefill(backend, startedAt) {
      if (isStrataBackend(backend)) return null
      if (backend === 'jake-ai4') {
        const slots = await requestJson(fetchImpl, `${urls[backend]}/slots`, {}, 700)
        return observeAI4Prefill(slots)
      }
      return readVllmPrefill(backend, startedAt)
    },
    stopAI4Prefetch: ai4.stopPrefetch,
    disposeAI4: ai4.dispose,
    async activity(backend, requestTimeoutMs = 1500) {
      if (isStrataBackend(backend)) {
        const live = await strataLive(backend, requestTimeoutMs)
        if (typeof live?.state !== 'string' || !Number.isFinite(live.queued)) throw new Error('Strata activity status is unavailable.')
        const running = live.running ?? (['reading', 'generating'].includes(live.state) ? 1 : 0)
        const waiting = Math.max(live.queued, live.waiting ?? 0, live.admitting ?? 0)
        return { running, waiting, busy: running > 0 || waiting > 0 || !['idle', 'unloaded'].includes(live.state) }
      }
      if (backend === 'jake-ai4') return ai4.activity(requestTimeoutMs)
      if (backend === 'maya') {
        const value = await requestJson(fetchImpl, `${urls.maya}/status`, {}, requestTimeoutMs)
        if (typeof value.busy !== 'boolean' || !Number.isFinite(value.queued)) throw new Error('Maya activity status is unavailable.')
        return { busy: value.busy || value.queued > 0 }
      }
      const response = await fetchImpl(backend === 'qwen' ? qwenMetricsUrl : `${urls.hyperinkling}/metrics`, { signal: AbortSignal.timeout(requestTimeoutMs) })
      if (!response.ok) throw new Error('Engine activity metrics are unavailable.')
      const activity = parseEngineActivity(await response.text())
      if (backend === 'qwen' && qwenQueueUrl) {
        try {
          const queue = await requestJson(fetchImpl, qwenQueueUrl, {}, requestTimeoutMs)
          if (!Array.isArray(queue.queue)) throw new Error('Qwen scheduler status is unavailable.')
          activity.busy ||= Boolean(queue.active) || queue.queue.length > 0
        } catch (error) {
          if (!isConnectionError(error) && !/HTTP 404\b/.test(error.message)) throw error
        }
      }
      return activity
    },
    async status(backend, requestTimeoutMs = timeoutMs) {
      if (isStrataBackend(backend)) {
        if (!urls[backend]) return { loaded: false }
        const health = await reachableStrata(backend, requestTimeoutMs)
        if (!health?.loaded && strataLoading.has(backend))
          return { loaded: false, loading: true, model: strataLoading.get(backend) }
        if (!health) throw new TypeError('fetch failed')
        const live = health.loaded ? await strataLive(backend, requestTimeoutMs).catch(() => null) : null
        return { ...health, live }
      }
      if (backend === 'jake-ai4') return ai4.status(requestTimeoutMs)
      if (backend === 'hyperinkling') return hyperinklingState(requestTimeoutMs)
      if (backend === 'maya') {
        const [health, metrics] = await Promise.all([
          requestJson(fetchImpl, `${urls.maya}/health`, {}, requestTimeoutMs),
          requestJson(fetchImpl, `${urls.maya}/metrics`, {}, requestTimeoutMs).catch(() => null),
        ])
        // Only live activity leaves this boundary; metrics history and log tails stay private.
        const { activity } = summarizeBackendStatus('maya', { ...health, live: metrics?.live })
        return { ...health, ...(activity ? { activity } : {}),
          ...(health.unloaded === true && prefetch.state ? { checkpointCache: prefetch.state } : {}) }
      }
      return requestJson(fetchImpl, `${urls[backend]}/status`, {}, requestTimeoutMs)
    },
    async loaded(backend, requestTimeoutMs = timeoutMs) {
      let status
      try {
        status = await this.status(backend, requestTimeoutMs)
      } catch (error) {
        // Local backends may be stopped between sessions. Treat a refused
        // connection as idle so bootstrap can still route to another model.
        if (isConnectionError(error)) return false
        throw error
      }
      if (backend === 'jake-ai4') return status.state !== 'unloaded'
      if (isStrataBackend(backend)) return status.loaded === true
      if (backend === 'maya') return isMayaLoaded(status)
      if (backend === 'hyperinkling') return status.sleeping === false
      return isQwenLoaded(status)
    },
    async released(backend) {
      if (backend !== 'maya') return !await this.loaded(backend, 5000)
      // Maya's health flag can stay "loaded" after an engine crash. Check the
      // native process gauge after the unload endpoint completes its GPU wait.
      let response
      try {
        response = await fetchImpl(`${urls.maya}/metrics/prometheus`, { signal: AbortSignal.timeout(5000) })
      } catch (error) {
        if (isConnectionError(error)) return false
        throw error
      }
      if (!response.ok) return false
      return /^maya:engine_alive\s+0(?:\.0+)?[ \t]*\r?$/m.test(await response.text())
    },
    async ensure(backend, model) {
      if (isStrataBackend(backend)) {
        let health = await reachableStrata(backend)
        if (!health?.loaded) {
          strataLoading.set(backend, model ?? health?.model ?? null)
          try {
            health ??= await waitForStrata(backend)
            if (!health.loaded) {
              await requestJson(fetchImpl, `${urls[backend]}/load`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
              }, strataLoadTimeoutMs)
              health = await strataHealth(backend, 5000)
            }
          } finally {
            strataLoading.delete(backend)
          }
        }
        if (!health.loaded || (model && health.model !== model)) throw new Error('Strata did not load the selected Qwen 4 model.')
        return health
      }
      if (backend === 'jake-ai4') return ai4.ensure()
      if (backend === 'maya') {
        prefetch.stop()
        try {
          const health = await requestJson(fetchImpl, `${urls.maya}/health`, {}, timeoutMs)
          if (health?.status === 'ok' && health?.unloaded !== true) return
          if (health?.status !== 'ok') throw new Error('Maya /health did not report status=ok')
          await requestJson(fetchImpl, `${urls.maya}/models/load`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'inkling-2-mini' }),
          }, loadTimeoutMs)
        } catch (error) {
          if (!isConnectionError(error)) throw error
          await startMaya({ python: mayaPython, cwd: mayaCwd, config: mayaConfig, host: mayaHost, port: mayaPort })
        }
        await waitForMaya()
        return
      }
      if (backend === 'qwen') {
        const modelId = model || qwenModel
        const expectedModel = qwenModelAliases[modelId] ?? modelId
        let status = await waitForQwen()
        if (status?.active_model === expectedModel && status?.engine_pid && !status?.loading_model) return status
        await requestJson(fetchImpl, `${urls.qwen}/load`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: modelId }),
        }, loadTimeoutMs)
        status = await waitForQwen()
        if (status?.active_model !== expectedModel || !status?.engine_pid) {
          throw new Error(`Qwen load endpoint returned, but ${expectedModel} is not reported as the active model`)
        }
        return status
      }
      if (backend !== 'hyperinkling') return
      let sleeping
      try {
        sleeping = (await hyperinklingState()).sleeping
      } catch (error) {
        if (isConnectionError(error)) {
          await startService({ distro, unit: serviceUnit })
        } else if (!isTransientHttpError(error)) {
          throw error
        }
        sleeping = await waitForHyperInkling()
      }
      if (sleeping) {
        await requestJson(fetchImpl, `${urls.hyperinkling}/wake_up`, { method: 'POST' }, timeoutMs)
        if ((await hyperinklingState()).sleeping) throw new Error('HyperInkling remained asleep after wake_up')
      }
    },
    async unload(backend, mode = 'normal') {
      if (backend === 'jake-ai4') return ai4.stop(mode)
      if (backend === 'hyperinkling') {
        if (mode === 'full') {
          await stopService({ distro, unit: serviceUnit })
          return { status: 'stopped' }
        }
        try {
          await requestJson(fetchImpl, `${urls.hyperinkling}/sleep?level=1&mode=wait`, { method: 'POST' }, timeoutMs)
          return { status: 'sleeping' }
        } catch (error) {
          if (!/HTTP 404\b/.test(error.message)) throw error
          await stopService({ distro, unit: serviceUnit })
          return { status: 'stopped' }
        }
      }
      const path = backend === 'maya' ? '/models/unload' : '/unload'
      const body = backend === 'maya' || isStrataBackend(backend) ? {} : { mode }
      let result
      try {
        result = await requestJson(fetchImpl, `${urls[backend]}${path}`, {
          method: 'POST',
          ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        }, timeoutMs)
      } catch (error) {
        if ((backend === 'maya' || isStrataBackend(backend)) && isConnectionError(error)) return { status: 'stopped' }
        if (isStrataBackend(backend) && error.status === 409) {
          throw Object.assign(new Error(`${backend} is still processing or has queued work.`, { cause: error }), { code: 'busy' })
        }
        throw error
      }
      const state = result?.status?.value ?? result?.status
      if (result?.ok === false || result?.busy === true || state === 'busy' || state === 'error') {
        throw new Error(`${backend} unload failed: ${result.message ?? state ?? 'backend reported failure'}`)
      }
      if (backend === 'maya' && state === 'unloaded') {
        if (mode === 'normal') prefetch.start()
        else prefetch.stop()
      }
      return result
    },
  }
}

/**
 * Serializes backend transitions while allowing requests to the selected backend
 * to overlap. Unknown initial state is reconciled from both live status APIs.
 */
export class BackendGate {
  constructor({ clients, aliases = BACKENDS, timeoutMs = DEFAULT_TIMEOUT_MS, recordUnload = () => {} }) {
    this.clients = clients
    this.aliases = aliases
    this.timeoutMs = timeoutMs
    this.recordUnload = recordUnload
    this.currentBackend = null
    this.activeRequests = 0
    this.pendingRequests = 0
    this.manualUnload = { phase: 'idle' }
    this.transitioning = false
    this.waiters = new Set()
    this.selectionRevision = 0
    this.switchStatus = null
    this.activeSessions = new Map()
    this.requestStreams = new Map()
    this.compactionStreams = new Map()
    this.checkRoute = () => {}
    this.pendingSessions = new Map()
    this.interruptingUnload = false
  }

  backendFor(provider) {
    return this.aliases[provider] ?? null
  }

  notify() {
    for (const wake of this.waiters) wake()
    this.waiters.clear()
  }

  async waitForChange() {
    await new Promise(resolve => this.waiters.add(resolve))
  }

  updateSwitch(phase, detail = {}) {
    if (!this.switchStatus) return
    this.switchStatus = { ...this.switchStatus, phase, updatedAt: Date.now(), ...detail }
  }

  isStale(revision) {
    return revision !== undefined && revision !== this.selectionRevision
  }

  async releaseForSwitch(backend, target, revision, knownLoaded = false) {
    if (this.clients.activity) {
      if (!knownLoaded && !await this.clients.loaded(backend, 5000)) return true
      const deadline = Date.now() + this.timeoutMs
      for (;;) {
        if (this.isStale(revision)) return false
        const { busy } = await this.clients.activity(backend, 2000)
        if (!busy) break
        this.updateSwitch('waiting-for-active-request', { from: backend })
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw new Error(`${backend} is still processing work. Try switching again after it finishes.`)
        await new Promise(resolve => setTimeout(resolve, Math.min(500, remaining)))
      }
    }
    if (this.isStale(revision)) return false
    // Park the outgoing model in RAM only when RAM allows, and never leave two models parked.
    let mode = target === 'strata-qwen4-lysios' ? 'full' : 'normal'
    if (mode === 'normal' && this.clients.parkable?.(backend) && this.clients.availableRamGb) {
      const freeGb = await this.clients.availableRamGb(backend).catch(() => undefined)
      if (typeof freeGb === 'number' && freeGb < PARK_MIN_FREE_GB) {
        mode = 'full'
        this.updateSwitch('unloading', { from: backend, parked: false, freeGb: Math.round(freeGb) })
      } else {
        for (const other of (await this.clients.parkedBackends?.().catch(() => [])) ?? []) {
          if (other !== backend && other !== target) {
            this.recordUnload('evict-parked', other, target)
            await this.clients.unload(other, 'full')
          }
        }
      }
    }
    if (mode === 'normal') this.updateSwitch('unloading', { from: backend })
    this.recordUnload(revision === undefined ? 'inference-switch' : 'selection-preload', backend, target)
    await this.clients.unload(backend, mode)
    if (this.clients.released && !await this.clients.released(backend)) {
      throw new Error(`Could not verify that ${backend} released its model. The next model was not started.`)
    }
    return true
  }

  async loadAfterSwitch(target, model, revision) {
    if (target === 'strata-qwen4-lysios') {
      // Lysios needs pinned host memory for its experts, even with free VRAM.
      for (const other of (await this.clients.parkedBackends?.()) ?? []) {
        if (this.isStale(revision)) return false
        this.recordUnload('evict-parked', other, target)
        await this.clients.unload(other, 'full')
      }
    }
    if (this.isStale(revision)) return false
    this.updateSwitch('loading')
    await this.clients.ensure?.(target, model)
    this.currentBackend = target
    return true
  }

  async reconcile(target, revision, model) {
    this.updateSwitch('checking-existing-models')
    const backends = Object.keys(BACKEND_URLS)
    const states = await Promise.all(backends.map(async backend => [backend, await this.clients.loaded(backend)]))
    for (const [backend, loaded] of states) {
      if (this.isStale(revision)) return false
      if (backend !== target && loaded) {
        if (!await this.releaseForSwitch(backend, target, revision, true)) return false
      }
    }
    return this.loadAfterSwitch(target, model, revision)
  }

  async transition(target, revision, model) {
    if (this.currentBackend === null) {
      return this.reconcile(target, revision, model)
    } else {
      const previous = this.currentBackend
      if (!await this.releaseForSwitch(previous, target, revision)) return false
      this.currentBackend = null
      return this.loadAfterSwitch(target, model, revision)
    }
  }

  /** Preload the selected local model before the next prompt, keeping the same GPU handoff lock as llm/stream. */
  async selectModel({ provider, model, sessionId }) {
    if (this.interruptingUnload) return
    const target = this.backendFor(provider)
    const revision = ++this.selectionRevision
    if (!target || !model) {
      this.switchStatus = null
      this.notify()
      return
    }
    this.switchStatus = {
      sessionId: String(sessionId ?? ''), provider, model, backend: target,
      phase: 'waiting', startedAt: Date.now(), updatedAt: Date.now(),
    }
    this.notify()

    for (;;) {
      if (this.isStale(revision)) return
      if (this.transitioning || this.activeRequests > 0) {
        this.updateSwitch('waiting-for-active-request', {
          blockingSessionIds: [...this.activeSessions.keys()],
        })
        await this.waitForChange()
        continue
      }
      this.transitioning = true
      try {
        if (this.currentBackend === target) {
          this.updateSwitch('checking-selected-backend')
          await this.clients.ensure?.(target, model)
        } else {
          const completed = await this.transition(target, revision, model)
          if (!completed && !this.isStale(revision)) continue
        }
        if (this.isStale(revision)) return
        this.currentBackend = target
        this.updateSwitch('ready', { from: undefined, finishedAt: Date.now() })
        return
      } catch (error) {
        if (!this.isStale(revision)) {
          this.updateSwitch('error', { error: error?.message ?? String(error), finishedAt: Date.now() })
        }
        return
      } finally {
        this.transitioning = false
        this.notify()
      }
    }
  }

  requestStream(sessionId) {
    return this.compactionStreams.get(sessionId) ?? this.requestStreams.get(sessionId)
  }

  async requestStage(sessionId, backend) {
    const stream = this.requestStream(sessionId)
    if (!stream || stream.backend !== backend) return undefined
    if (stream.generating) return 'generating'
    if (backend === 'maya' || this.activeRequests !== 1 || !this.clients.activity) return 'awaiting-output'
    try {
      const activity = await this.clients.activity(backend, 900)
      if (this.requestStream(sessionId) !== stream) return undefined
      if (stream.generating) return 'generating'
      if (activity.running === 1 && activity.waiting === 0) return 'processing-prompt'
      if (activity.running === 0 && activity.waiting === 1) return 'queued'
    } catch { /* A missing metric does not establish an engine phase. */ }
    return 'awaiting-output'
  }

  async statusSnapshot(sessionId) {
    const current = this.switchStatus
    const stream = this.requestStream(sessionId)
    const compaction = this.compactionStreams.get(sessionId)
    const scopedActivity = backend => Boolean(sessionId && this.currentBackend === backend
      && this.activeRequests === 1 && this.activeSessions.get(String(sessionId)) === 1)
    const streamStatus = () => ({
      scopedStream: true,
      requestStage: stream.generating ? 'generating' : 'awaiting-output',
      ...(compaction && { summaryOutput: compactionOutput(compaction) }),
    })
    const observedStream = () => ({
      sessionId, backend: stream.backend ?? stream.provider, phase: 'serving',
      scopedActivity: false, observed: true, startedAt: stream.startedAt, ...streamStatus(),
    })
    if (stream?.backend === null || (compaction && !scopedActivity(compaction.backend))) return observedStream()
    const scopedStatus = async (backend, status) => {
      const stage = await this.requestStage(sessionId, backend)
      if (scopedActivity(backend) && stream?.backend === backend && (stage === 'processing-prompt'
        || (backend === 'jake-ai4' && stage === 'awaiting-output'))) {
        try {
          const prefill = await this.clients.prefill?.(backend, stream.startedAt)
          if (prefill && scopedActivity(backend) && this.requestStream(sessionId) === stream && !stream.generating)
            status = { ...status, activity: prefill }
        } catch { /* Keep phase-only status when progress is unavailable. */ }
      }
      const ownStream = stream?.backend === backend && this.requestStream(sessionId) === stream
      return {
        ...(ownStream ? streamStatus() : {}),
        scopedActivity: scopedActivity(backend),
        requestStage: ownStream && stream.generating ? 'generating' : stage,
        backendStatus: status,
      }
    }
    const otherSession = current && sessionId && current.sessionId !== sessionId
    const ownsActivity = scopedActivity(this.currentBackend)
    if (otherSession && !ownsActivity && !stream) return null
    if (otherSession || !current || (ownsActivity && this.currentBackend !== current.backend)
      || (current.finishedAt && Date.now() - current.finishedAt > 12000)) {
      const backends = ownsActivity ? [this.currentBackend]
        : stream?.backend ? [stream.backend] : Object.keys(BACKEND_URLS)
      for (const backend of backends) {
        try {
          const raw = await this.clients.status(backend, 900)
          const status = summarizeBackendStatus(backend, raw)
          if (['ready', 'loading'].includes(status.state)) return {
            sessionId: String(sessionId ?? ''), backend,
            model: status.model || backend, phase: status.state === 'loading' ? 'loading' : 'serving',
            startedAt: stream?.startedAt ?? Date.now(), updatedAt: Date.now(), observed: true,
            ...await scopedStatus(backend, status),
          }
        } catch { /* An unavailable backend cannot report a lifecycle state. */ }
      }
      return compaction && this.requestStream(sessionId) === stream ? observedStream() : null
    }
    const completedAt = current.finishedAt ?? current.updatedAt
    const active = !['ready', 'error'].includes(current.phase)
    const retentionMs = current.phase === 'error' ? 30_000 : 12_000
    if (!active && Date.now() - completedAt > retentionMs) return null
    let backend = null
    try { backend = await this.clients.status(current.backend, 1800) } catch { /* the phase remains visible while the backend is starting */ }
    return {
      ...current,
      blockingSessionIds: current.phase === 'waiting-for-active-request'
        ? [...this.activeSessions.keys()] : [],
      ...await scopedStatus(current.backend, summarizeBackendStatus(current.backend, backend)),
    }
  }

  async acquire(provider, sessionId, model) {
    if (this.backendFor(provider) === null) return () => {}
    if (this.interruptingUnload) throw new Error('Local inference stopped for model unload.')
    const key = sessionId == null ? '' : String(sessionId)
    this.pendingRequests += 1
    if (key) this.pendingSessions.set(key, (this.pendingSessions.get(key) ?? 0) + 1)
    try { return await this.acquireLease(provider, sessionId, model) }
    finally {
      this.pendingRequests -= 1
      const remaining = (this.pendingSessions.get(key) ?? 0) - 1
      if (remaining > 0) this.pendingSessions.set(key, remaining)
      else this.pendingSessions.delete(key)
    }
  }

  async acquireLease(provider, sessionId, model) {
    const target = this.backendFor(provider)
    if (target === null) return () => {}

    for (;;) {
      if (this.interruptingUnload) throw new Error('Local inference stopped for model unload.')
      this.checkRoute(provider, sessionId, model)
      if (this.transitioning || (this.currentBackend !== target && this.activeRequests > 0)) {
        await this.waitForChange()
        continue
      }
      if (this.currentBackend === target && this.activeRequests > 0) {
        this.activeRequests += 1
        return this.releaseOnce(sessionId)
      }
      // Keep the transition lock held until this request owns a lease. If we
      // wake competing waiters inside transition(), one could switch backends
      // before this caller increments activeRequests.
      this.transitioning = true
      let showRequestLoad = false
      try {
      showRequestLoad = this.currentBackend !== target
      if (showRequestLoad) {
        this.switchStatus = {
          sessionId: String(sessionId ?? ''), provider, model, backend: target,
          phase: 'loading', startedAt: Date.now(), updatedAt: Date.now(),
        }
      }
        if (this.currentBackend === target) await this.clients.ensure?.(target, model)
        else await this.transition(target, undefined, model)
        if (this.interruptingUnload) throw new Error('Local inference stopped for model unload.')
        this.checkRoute(provider, sessionId, model)
        if (showRequestLoad) this.updateSwitch('ready', { finishedAt: Date.now() })
        this.activeRequests += 1
        this.addActiveSession(sessionId)
        this.transitioning = false
        this.notify()
        return this.releaseOnce(sessionId, true)
      } catch (error) {
        if (showRequestLoad) this.updateSwitch('error', { error: error?.message ?? String(error), finishedAt: Date.now() })
        this.transitioning = false
        this.notify()
        throw error
      }
    }
  }

  addActiveSession(sessionId) {
    if (sessionId === undefined || sessionId === null || sessionId === '') return
    const key = String(sessionId)
    this.activeSessions.set(key, (this.activeSessions.get(key) ?? 0) + 1)
  }

  async localStatusSnapshot() {
    const backends = await Promise.all(Object.keys(BACKEND_URLS).map(async backend => {
      try {
        const raw = await this.clients.status(backend, 1200)
        const info = summarizeBackendStatus(backend, raw)
        const idleQwen = backend === 'qwen' && !raw?.engine_pid && !raw?.loading_model && !raw?.active_model && !raw?.parked_model
        return { backend, ...info, state: idleQwen ? 'unloaded' : info.state === 'starting' ? 'unknown' : info.state, model: info.model ?? null }
      } catch (error) {
        return { backend, state: isConnectionError(error) ? 'offline' : 'unknown', model: null }
      }
    }))
    const activity = await Promise.all(backends.filter(item => ['ready', 'loading'].includes(item.state)).map(async item => {
      try { return (await this.clients.activity?.(item.backend, 1200))?.busy === true }
      catch { return true }
    }))
    const backendBusy = activity.some(Boolean)
    return { ok: true, currentBackend: this.currentBackend, activeRequests: this.activeRequests, backendBusy,
      pendingRequests: this.pendingRequests, transitioning: this.transitioning,
      unload: { ...this.manualUnload }, backends }
  }

  async interruptAndUnload(sessionId, mode, stopSessions) {
    if (this.interruptingUnload || this.manualUnload.phase === 'unloading')
      throw Object.assign(new Error('A model unload is already in progress.'), { code: 'busy' })
    this.interruptingUnload = true
    ++this.selectionRevision
    this.switchStatus = null
    this.manualUnload = { phase: 'interrupting', startedAt: Date.now(), mode }
    try {
      const sessions = new Set([...this.activeSessions.keys(), ...this.pendingSessions.keys()])
      const activeOwned = [...this.activeSessions.values()].reduce((sum, count) => sum + count, 0)
      if (activeOwned !== this.activeRequests)
        throw Object.assign(new Error('Some local inference is outside an attached DSH session.'), { code: 'busy' })
      if (sessionId) sessions.add(sessionId)
      stopSessions([...sessions])
      this.notify()
      const deadline = Date.now() + 25_000
      for (;;) {
        try {
          return await this.unloadIdle('all', sessionId, mode, true)
        } catch (error) {
          if (error?.code !== 'busy' || Date.now() >= deadline) throw error
          this.manualUnload = { ...this.manualUnload, phase: 'interrupting' }
          await new Promise(resolve => setTimeout(resolve, 250))
        }
      }
    } catch (error) {
      this.manualUnload = { ...this.manualUnload, phase: 'error', error: error.message, finishedAt: Date.now() }
      throw error
    } finally {
      this.interruptingUnload = false
      this.notify()
    }
  }

  async unloadIdle(backend = 'all', sessionId, mode = 'normal', afterInterrupt = false) {
    if (backend !== 'all' && !Object.hasOwn(BACKEND_URLS, backend)) throw Object.assign(new Error('Unknown local backend.'), { code: 'invalid_backend' })
    if (!['normal', 'full'].includes(mode)) throw Object.assign(new Error('Invalid unload mode.'), { code: 'invalid_mode' })
    if (this.activeRequests > 0 || this.pendingRequests > 0 || this.transitioning || (this.interruptingUnload && !afterInterrupt)) {
      throw Object.assign(new Error('Local inference or a model switch is active. Wait for it to finish before unloading.'), { code: 'busy' })
    }
    // Acquire synchronously before any backend probe; new requests must wait for this handoff.
    this.transitioning = true
    ++this.selectionRevision
    if (mode === 'full' && (backend === 'all' || backend === 'maya')) this.clients.stopMayaPrefetch?.()
    if (mode === 'full' && (backend === 'all' || backend === 'jake-ai4')) this.clients.stopAI4Prefetch?.()
    this.manualUnload = { phase: 'unloading', startedAt: Date.now(), backend, sessionId, mode }
    const unloaded = []
    try {
      const resident = []
      for (const target of backend === 'all' ? Object.keys(BACKEND_URLS) : [backend]) {
        const loaded = await this.clients.loaded(target, 5000)
        let parked = false
        if (mode === 'full' && target === 'qwen' && this.clients.status) {
          try { parked = Boolean((await this.clients.status(target, 5000))?.parked_model) }
          catch (error) { if (!isConnectionError(error)) throw error }
        }
        if (!loaded && !parked) continue
        resident.push(target)
        if (loaded && (await this.clients.activity?.(target, 2000))?.busy)
          throw Object.assign(new Error(`${target} is still processing or has queued work. Wait before unloading.`), { code: 'busy' })
      }
      for (const target of resident) {
        this.recordUnload('manual-unload', target, mode)
        await this.clients.unload(target, mode)
        if (await this.clients.loaded(target, 5000)) throw new Error(`${target} still reports a resident model after unload.`)
        if (mode === 'full' && target === 'qwen'
          && (await this.clients.status?.(target, 5000))?.parked_model)
          throw new Error('Qwen still reports model weights retained in RAM.')
        unloaded.push(target)
        if (this.currentBackend === target) this.currentBackend = null
      }
      if (backend === 'all') this.currentBackend = null
      const status = unloaded.length ? 'unloaded' : 'already_idle'
      this.manualUnload = { ...this.manualUnload, phase: 'unloaded', finishedAt: Date.now(), status, unloaded }
      return { ok: true, status, unloaded }
    } catch (error) {
      this.manualUnload = { ...this.manualUnload, phase: 'error', error: error?.message ?? String(error), unloaded, finishedAt: Date.now() }
      throw error
    } finally {
      this.transitioning = false
      this.notify()
    }
  }

  releaseOnce(sessionId, alreadyAdded = false) {
    if (!alreadyAdded) this.addActiveSession(sessionId)
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeRequests -= 1
      if (sessionId !== undefined && sessionId !== null && sessionId !== '') {
        const key = String(sessionId)
        const count = this.activeSessions.get(key) ?? 0
        if (count <= 1) this.activeSessions.delete(key)
        else this.activeSessions.set(key, count - 1)
      }
      if (this.activeRequests === 0) this.notify()
      else if (this.switchStatus?.phase === 'waiting-for-active-request') {
        this.updateSwitch('waiting-for-active-request', { blockingSessionIds: [...this.activeSessions.keys()] })
        this.notify()
      }
    }
  }
}

export function summarizeBackendStatus(name, status) {
  if (!status) return { state: 'starting' }
  if (name === 'jake-ai4') return status
  if (isStrataBackend(name)) {
    if (status.loading === true) return { state: 'loading', model: status.model ?? null, unloaded: true }
    const live = status.live
    const slots = Array.isArray(live?.slots) ? live.slots.filter(slot => slot.state !== 'idle') : []
    const reader = slots.length === 1 && live.state === 'reading' && slots[0].state === 'reading' ? slots[0] : null
    const slotProgress = reader && Number.isSafeInteger(reader.prompt_read) && Number.isSafeInteger(reader.prompt_tokens)
      && reader.prompt_read >= 0 && reader.prompt_tokens > 0 && reader.prompt_read <= reader.prompt_tokens
    const activity = slotProgress ? { ...live,
      prompt_read: live.prompt_read ?? reader.prompt_read, prompt_total: live.prompt_total ?? reader.prompt_tokens,
    } : live
    const summary = summarizeBackendStatus('maya', { ...status, activity, unloaded: status.loaded !== true })
    return { ...summary, contextWindow: status.max_context ?? null }
  }
  if (name === 'maya') {
    const live = status.activity ?? status.live
    let activity
    if (live && ['reading', 'generating', 'idle'].includes(live.state)) {
      activity = { state: live.state }
      for (const key of ['prompt_read', 'prompt_total', 'prompt_reused', 'prefill_tok_s_mean']) {
        const value = key === 'prompt_reused' ? live.prompt_reused ?? live.reused : live[key]
        activity[key] = Number.isFinite(value) && value >= 0 ? value : null
      }
      if (live.state === 'generating' && Number.isFinite(live.generated) && live.generated >= 0) {
        activity.generated = live.generated
      }
      if (live.state === 'generating' && Number.isFinite(live.tok_s) && live.tok_s > 0) activity.tok_s = live.tok_s
    }
    return {
      ...(activity ? { activity } : {}),
      state: status.unloaded === true ? 'unloaded'
        : status.status === 'reloading' || status.status === 'updating' ? status.status
          : status.status === 'ok' ? 'ready' : 'starting',
      model: status.model ?? null,
      version: status.version ?? null,
      unloaded: status.unloaded === true,
      ...(['warming', 'prefetched'].includes(status.checkpointCache) ? { checkpointCache: status.checkpointCache } : {}),
    }
  }
  if (name === 'qwen') {
    return {
      state: status.loading_model ? 'loading' : status.parked_model ? 'parked'
        : status.active_model && status.engine_pid ? 'ready'
          : status.last_error ? 'error' : 'starting',
      model: status.active_model ?? status.loading_model ?? status.parked_model ?? null,
      loading: Boolean(status.loading_model),
      engine: Boolean(status.engine_pid),
      error: status.last_error ?? null,
    }
  }
  return { state: status.sleeping === false ? 'ready' : status.sleeping === true ? 'sleeping' : 'starting' }
}

export function parseEngineActivity(text) {
  const values = { running: null, waiting: null }
  for (const line of text.split(/\r?\n/)) {
    const match = /^vllm:num_requests_(running|waiting)(?:\{[^}]*\})?\s+([\d.eE+-]+)\s*$/.exec(line)
    if (!match) continue
    const value = Number(match[2])
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid engine activity metric.')
    values[match[1]] = (values[match[1]] ?? 0) + value
  }
  if (values.running === null || values.waiting === null) throw new Error('Engine activity metrics are incomplete.')
  return { ...values, busy: values.running > 0 || values.waiting > 0 }
}

export function createSwitchStatusHandler(gate) {
  return async function handle(request) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    const url = new URL(request.url)
    if ([...url.searchParams.keys()].some(key => key !== 'sessionId')
      || url.searchParams.getAll('sessionId').length > 1) {
      return new Response('{"error":"invalid_query"}', {
        status: 400, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    const snapshot = await gate.statusSnapshot(url.searchParams.get('sessionId'))
    if (url.searchParams.has('sessionId') && snapshot?.sessionId !== url.searchParams.get('sessionId')) {
      return new Response('null', {
        status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    return new Response(JSON.stringify(snapshot), {
      status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}

function compactionOutput(stream) {
  if (stream.outputTokens !== undefined) return { tokens: stream.outputTokens, estimated: false }
  if (!stream.outputCharacters) return undefined
  // Match the native DSH token meter's estimate until the provider returns usage.
  const tokens = Math.ceil(stream.outputCharacters / 4)
  const duration = stream.lastOutputAt - stream.outputStartedAt
  return { tokens, estimated: true, ...(duration >= 700 && { estimatedTps: tokens * 1000 / duration }) }
}

function guardedStream(gate, options, next) {
  return (async function* () {
    const { provider, sessionId, model, signal, purpose } = options
    const backend = gate.backendFor(provider)
    signal?.throwIfAborted()
    const release = backend ? await gate.acquire(provider, sessionId, model) : null
    const stream = { backend: backend || null, provider, generating: false, startedAt: Date.now() }
    const isCompaction = sessionId && purpose === 'compaction'
    if (sessionId) gate.requestStreams.set(sessionId, stream)
    if (isCompaction) {
      stream.outputCharacters = 0
      gate.compactionStreams.set(sessionId, stream)
    }
    try {
      signal?.throwIfAborted()
      for await (const chunk of next()) {
        const text = chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' ? chunk.text : null
        if (text || chunk.type === 'tool-call-delta' && (chunk.name || chunk.argumentsDelta)) stream.generating = true
        if (isCompaction) {
          if (text) {
            stream.lastOutputAt = Date.now()
            stream.outputStartedAt ??= stream.lastOutputAt
            stream.outputCharacters += text.length
          }
          const outputTokens = chunk.type === 'usage' ? chunk.usage?.outputTokens : undefined
          if (Number.isSafeInteger(outputTokens) && outputTokens >= 0) stream.outputTokens = outputTokens
        }
        yield chunk
      }
    } finally {
      if (gate.requestStreams.get(sessionId) === stream) gate.requestStreams.delete(sessionId)
      if (gate.compactionStreams.get(sessionId) === stream) gate.compactionStreams.delete(sessionId)
      release?.()
    }
  })()
}

export function apply(ctx, config = {}) {
  const clients = createBackendClients(config)
  ctx.effect(() => clients.stopMayaPrefetch, 'Maya checkpoint cache warmer')
  ctx.effect(() => clients.disposeAI4, 'Jake AI4 lifecycle')
  const recordUnload = (cause, backend, destination) => {
    try { ctx.logger('maya-backend-gate').info('Unload requested: %s %s → %s', cause, backend, destination) }
    catch { /* A diagnostic must not block a model switch. */ }
  }
  const gate = new BackendGate({ clients, aliases: config.aliases ?? BACKENDS, timeoutMs: config.timeoutMs, recordUnload })
  if (config.hermesBridge === true) {
    const log = ctx.logger('hermes-model-bridge')
    ctx.effect(() => {
      const configPath = join(homedir(), '.dsh', 'mesh', 'config.json')
      const { localKey } = JSON.parse(readFileSync(configPath, 'utf8'))
      const key = typeof localKey === 'string' ? localKey
        : localKey.file ? readFileSync(resolve(dirname(configPath), localKey.file), 'utf8').trim()
        : process.env[localKey.env]
      const onError = error => log.error(error?.message ?? String(error))
      const server = createHermesBridge(gate, key, { onError, fallbackProvider: config.hermesBridgeDefaultProvider })
      let retries = 20
      let timer
      let disposed = false
      server.on('error', error => {
        if (disposed) return
        if (error.code === 'EADDRINUSE' && retries-- > 0) {
          timer = setTimeout(() => server.listen(18764, '127.0.0.1'), 250)
        } else onError(error)
      })
      server.listen(18764, '127.0.0.1')
      return () => {
        disposed = true
        clearTimeout(timer)
        server.close()
      }
    }, 'Hermes local model bridge')
  }
  ctx.on('llm/stream', (options, next) => guardedStream(gate, options, next))
  installModelFamily(ctx, gate)
  // The picker changes the session's route. Loading on selection can evict
  // a useful prefix even if the operator never sends to that model.
  if (config.preloadOnSelection === true) {
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'model/selection') return
      void gate.selectModel({ ...event.data, sessionId: session.id })
    })
  }
  ctx.inject(['connection'], (connectionCtx) => {
    const registry = connectionCtx.connection.fetch
    connectionCtx.effect(() => registry.register({
      path: SWITCH_STATUS_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: createSwitchStatusHandler(gate),
    }), 'Live local-model switch status')
    connectionCtx.effect(() => registry.register({
      path: LOCAL_MODEL_ROUTE,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: createLocalModelHandler(gate, {
        stopSessions(ids) {
          const agents = connectionCtx.get('agents')
          if (!agents) throw new Error('DSH session control is unavailable.')
          const attached = ids.map(id => agents.get(id)).filter(Boolean)
          if (ids.some(id => gate.activeSessions.has(id) && !agents.get(id)))
            throw Object.assign(new Error('A busy local session could not be attached for stopping.'), { code: 'busy' })
          for (const agent of attached) agent.cancel({ kind: 'user' }, { keepInbox: true })
        },
      }),
    }), 'Local model unload controls')
  })
  return gate
}
