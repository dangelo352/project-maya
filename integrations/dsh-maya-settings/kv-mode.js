import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const response = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
export function sameOrigin(request) {
  const host = request.headers.get('x-forwarded-host')?.split(',')[0].trim() || request.headers.get('host')
  try {
    return !!host && new URL(request.headers.get('origin')).host.toLowerCase() === host.toLowerCase()
      && request.headers.get('sec-fetch-site') !== 'cross-site'
  } catch { return false }
}

export function runModeSwitch(mode, progress) {
  return new Promise((resolve, reject) => {
    const child = spawn('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File',
      fileURLToPath(new URL('../../tools/Switch-Maya-KV.ps1', import.meta.url)),
      '-Mode', mode === 'adaptive' ? 'Adaptive' : 'Standard'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stdout.on('data', chunk => {
      if (String(chunk).includes('Reloading Maya')) progress('loading')
    })
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000) })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr || `Mode switch exited (${code}).`)))
  })
}

export function createKVModeHandler({ fetchImpl = fetch, runSwitch = runModeSwitch,
  requestedMode = () => existsSync(fileURLToPath(new URL('../../build/windows-cuda-ik2-release/maya-elastic-kv.enabled', import.meta.url))) ? 'adaptive' : 'standard',
} = {}) {
  let operation = null
  let sequence = 0
  async function status() {
    try {
      const result = await fetchImpl('http://127.0.0.1:18022/metrics', { signal: AbortSignal.timeout(4000) })
      if (!result.ok) throw new Error('metrics unavailable')
      const metrics = await result.json()
      const healthResult = await fetchImpl('http://127.0.0.1:18022/health', { signal: AbortSignal.timeout(4000) })
      if (!healthResult.ok) throw new Error('health unavailable')
      const health = await healthResult.json()
      const loaded = health.unloaded !== true
      const flag = metrics.engine?.elastic_kv
      return { mode: loaded ? (flag === 1 ? 'adaptive' : flag === 0 ? 'standard' : 'unknown') : requestedMode(), loaded,
        context: metrics.engine?.max_context ?? null, operation: operation ? { ...operation } : null }
    } catch {
      return { mode: 'unknown', loaded: false, context: null, operation: operation ? { ...operation } : null }
    }
  }
  return async request => {
    if (new URL(request.url).search) return response({ error: 'query_not_supported' }, 400)
    if (request.method === 'GET') return response(await status())
    if (request.method !== 'POST') return response({ error: 'method_not_allowed' }, 405)
    if (!sameOrigin(request)) return response({ error: 'same_origin_required' }, 403)
    if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json'))
      return response({ error: 'json_required' }, 415)
    let body
    try { body = await request.json() } catch { return response({ error: 'invalid_json' }, 400) }
    if (!['adaptive', 'standard'].includes(body?.mode)) return response({ error: 'invalid_mode' }, 400)
    if (operation && ['waiting', 'loading'].includes(operation.phase))
      return response({ operation: { ...operation }, error: operation.mode === body.mode ? undefined : 'switch_in_progress' },
        operation.mode === body.mode ? 202 : 409)
    const current = operation = { id: ++sequence, mode: body.mode, phase: 'waiting', error: null }
    // Return immediately; the server owns the job if a phone disconnects or closes Settings.
    Promise.resolve().then(() => runSwitch(current.mode, phase => {
      if (operation === current && ['waiting', 'loading'].includes(phase)) current.phase = phase
    })).then(() => { current.phase = 'ready' }, error => {
      current.phase = 'failed'; current.error = String(error.message || error).slice(-1000)
    })
    return response({ operation: { ...current } }, 202)
  }
}
