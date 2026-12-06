import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const MAX_REQUEST_BYTES = 32 * 1024 * 1024

const routes = {
  'hyperqwen-local': ['http://127.0.0.1:18026', ['qwen3.8-27b', 'qwen3.8-27b-orcarouter']],
  'maya-local': ['http://127.0.0.1:18022', ['inkling-2-mini']],
  'hyperinkling-local': ['http://127.0.0.1:18023', ['inkling-2-mini']],
  'jake-ai4-local': ['http://127.0.0.1:18027', ['jake-ai4-24dense']],
  'strata-qwen4-local': ['http://127.0.0.1:18044', ['qwen4-35b-a3b-openuncensored-q4-k-m']],
  'strata-qwen4-fused-local': ['http://127.0.0.1:18049', ['qwen4-35b-a3b-openuncensored-iq4-xs']],
  'strata-qwen4-lysios-local': ['http://127.0.0.1:18050', ['qwen4-obliteratus-q4-k-m']],
}

const FOLLOW_MODEL = 'dsh-current'
const providerByBackend = {
  qwen: 'hyperqwen-local', maya: 'maya-local',
  hyperinkling: 'hyperinkling-local', 'jake-ai4': 'jake-ai4-local',
  'strata-qwen4': 'strata-qwen4-local', 'strata-qwen4-fused': 'strata-qwen4-fused-local',
  'strata-qwen4-lysios': 'strata-qwen4-lysios-local',
}

async function activeRoute(gate, fallbackProvider) {
  const state = await gate.localStatusSnapshot()
  const known = state.backends.filter(item => Object.hasOwn(providerByBackend, item.backend))
  const selected = known.find(item => item.backend === state.currentBackend)
  const ready = known.find(item => item.state === 'ready')
  const fallback = fallbackProvider
    ? known.find(item => providerByBackend[item.backend] === fallbackProvider)
    : known.find(item => ['loading', 'parked', 'sleeping'].includes(item.state))
  const backend = selected ?? ready ?? fallback
  const provider = providerByBackend[backend?.backend] ?? fallbackProvider ?? 'hyperqwen-local'
  const [upstream, ids] = routes[provider]
  return { provider, upstream, model: ids.includes(backend?.model) ? backend.model : ids[0] }
}

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

export function createHermesBridge(gate, key, { fetchImpl = fetch, onError = () => {}, fallbackProvider } = {}) {
  if (typeof key !== 'string' || key.length < 32) throw new Error('Hermes bridge needs the local Mesh key')
  if (fallbackProvider !== undefined && !Object.hasOwn(routes, fallbackProvider)) {
    throw new Error('Hermes bridge fallback provider must be a configured local route')
  }
  const expected = Buffer.from('Bearer ' + key)
  return createServer(async (request, response) => {
    const error = (status, message) => reply(response, status, { error: { message } })
    const supplied = Buffer.from(request.headers.authorization ?? '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return error(401, 'Local bearer token required')
    const match = request.url?.match(/^\/([a-z0-9-]+)\/v1\/(models|active|chat\/completions)$/)
    const follow = match?.[1] === FOLLOW_MODEL
    const route = match && Object.hasOwn(routes, match[1]) ? routes[match[1]] : null
    if (!route && !follow) return error(404, 'Unknown local model route')
    const [, routeName, path] = match
    const models = follow ? [FOLLOW_MODEL] : route[1]
    if (follow && request.method === 'GET' && path === 'active') {
      try {
        const { provider, model } = await activeRoute(gate, fallbackProvider)
        return reply(response, 200, { provider, model })
      } catch (err) {
        onError(err)
        return error(503, 'Cannot read the active DSH model')
      }
    }
    if (request.method === 'GET' && path === 'models') {
      const data = models.map(id => ({ id, object: 'model', owned_by: routeName }))
      if (follow) {
        try {
          const { upstream, model } = await activeRoute(gate, fallbackProvider)
          const res = await fetchImpl(upstream + '/v1/models', { signal: AbortSignal.timeout(3000) })
          if (!res.ok) throw new Error('Active model metadata is unavailable')
          const entry = (await res.json()).data?.find(item => item.id === model)
          const limit = entry?.context_length ?? entry?.context_window ?? entry?.max_model_len ?? entry?.meta?.n_ctx
          if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Active model has no context metadata')
          data[0].context_length = limit
        } catch (err) {
          onError(err)
          return error(503, 'Cannot read the active DSH model context')
        }
      }
      return reply(response, 200, { object: 'list', data })
    }
    if (request.method !== 'POST' || path !== 'chat/completions')
      return error(405, 'Method not allowed')

    const disconnect = new AbortController()
    response.on('close', () => disconnect.abort())
    let release
    try {
      let size = 0
      const chunks = []
      for await (const chunk of request) {
        size += chunk.length
        if (size > MAX_REQUEST_BYTES) return error(413, 'Model request is too large')
        chunks.push(chunk)
      }
      const payload = Buffer.concat(chunks)
      let body
      try { body = JSON.parse(payload.toString('utf8')) }
      catch { return error(400, 'Expected a JSON model request') }
      if (!body || !models.includes(body.model)) return error(400, 'Model is unavailable on this route')
      const { provider, upstream, model } = follow ? await activeRoute(gate, fallbackProvider)
        : { provider: routeName, upstream: route[0], model: body.model }
      if (!gate.backendFor(provider)) return error(503, 'Local model gate is unavailable')
      disconnect.signal.throwIfAborted()
      release = await gate.acquire(provider, undefined, model)
      disconnect.signal.throwIfAborted()
      const upstreamResponse = await fetchImpl(upstream + '/v1/chat/completions', {
        method: 'POST',
        body: follow ? JSON.stringify({ ...body, model }) : payload,
        headers: { 'content-type': 'application/json' },
        signal: disconnect.signal,
      })
      response.writeHead(upstreamResponse.status, {
        'content-type': upstreamResponse.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
        'x-dsh-served-model': model,
      })
      if (upstreamResponse.body) await pipeline(Readable.fromWeb(upstreamResponse.body), response)
      else response.end()
    } catch (err) {
      if (!disconnect.signal.aborted) {
        onError(err)
        if (!response.headersSent) error(502, 'Local model request failed. Check the DSH logs.')
        else response.destroy(err)
      }
    } finally {
      release?.()
    }
  })
}
