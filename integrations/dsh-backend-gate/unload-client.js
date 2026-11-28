export const localModelRoute = '/api/dsh-local-model'
export const pollIntervalMs = 4000
export const noticeDurationMs = 15000
// Declared by dsh-client-ui-model-selection/src/client/slots.ts and rendered in ModelSelect's root menu.
export const unloadSlot = 'conversation.input.model.options'
const localBackends = new Set(['qwen', 'maya', 'hyperinkling'])
const warning = 'Unload all local GPU models. Unloading clears the active prompt cache. Normal unload keeps Qwen weights in RAM for fast resume and prefetches Maya’s weights into the Windows file cache when memory permits. Fully unload stops engines and background prefetch. Windows reclaims file cache as needed. New requests and goals may reload models.'

export async function requestLocalModels(fetchImpl, { sessionId, signal, unload = false, mode = 'normal', interrupt = false, csrfToken } = {}) {
  const freshToken = async () => {
    const snapshot = await requestLocalModels(fetchImpl, { signal })
    if (typeof snapshot.csrfToken !== 'string' || !snapshot.csrfToken.trim()) {
      throw new Error('Local model endpoint did not provide a CSRF token. Refresh status and retry.')
    }
    return snapshot.csrfToken
  }
  const options = { method: unload ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store', signal }
  if (unload) {
    const token = typeof csrfToken === 'string' && csrfToken.trim() ? csrfToken : await freshToken()
    options.headers = { 'Content-Type': 'application/json', 'x-dsh-csrf-token': token }
    options.body = JSON.stringify({ backend: 'all', mode, ...(interrupt ? { interrupt: true } : {}), ...(sessionId ? { sessionId } : {}) })
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetchImpl(localModelRoute, options)
    let data
    try { data = await response.json() } catch { /* Report invalid/error responses below. */ }
    // This exact rejection guarantees the server dispatched no action. Other failures are ambiguous.
    if (unload && attempt === 0 && response.status === 403 && data?.error === 'csrf_token_required') {
      options.headers = { ...options.headers, 'x-dsh-csrf-token': await freshToken() }
      continue
    }
    if (!response.ok || data?.ok !== true) {
      const message = data?.message || data?.error || `Local model endpoint returned HTTP ${response.status}`
      throw new Error(response.status === 409 ? `Local models are busy. ${message}` : message)
    }
    if (unload && !['unloaded', 'already_idle'].includes(data.status)) {
      throw new Error('Local model endpoint did not confirm unload. Check status and retry.')
    }
    return data
  }
}

export function unloadView(snapshot, { inFlight = false, locked = false, notice = null, statusError = null, now = Date.now() } = {}) {
  const backends = (snapshot?.backends || []).filter(item => localBackends.has(item.backend))
  const hidden = backends.length === 0 || backends.every(item => ['offline', 'unloaded'].includes(item.state) && !item.checkpointCache)
  const unloading = Boolean(inFlight || ['interrupting', 'unloading'].includes(snapshot?.unload?.phase))
  const busy = Boolean(locked || unloading || snapshot?.backendBusy || snapshot?.transitioning
    || snapshot?.activeRequests > 0 || snapshot?.pendingRequests > 0)
  const interrupt = busy && !unloading && snapshot?.supportsInterrupt === true
  const recent = notice && now - notice.at < noticeDurationMs ? notice : null
  // A fresh ready/loading state supersedes a previous success: a request may have reloaded it.
  const success = recent?.kind === 'success' && backends.every(item => (recent.mode === 'full' ? ['offline', 'unloaded', 'sleeping'] : ['offline', 'unloaded', 'sleeping', 'parked']).includes(item.state))
  const error = recent?.kind === 'error' ? recent.message : statusError ||
    (snapshot?.unload?.phase === 'error' ? snapshot.unload.error || 'Unload failed. Retry when idle.' : null)
  const states = backends.map(item => {
    const name = { qwen: 'Qwen', maya: 'Maya', hyperinkling: 'Hyperinkling' }[item.backend]
    const cache = { warming: 'warming weight cache', prefetched: 'weights prefetched' }[item.checkpointCache]
    const state = item.backend === 'qwen' && item.state === 'parked' ? 'ready in RAM' : cache || item.state || 'unknown'
    return `${name}: ${state}`
  }).join(' · ')
  return {
    visible: unloading || interrupt || !hidden || !!recent,
    disabled: (busy && !interrupt) || !!statusError || !snapshot || (hidden && !interrupt),
    interrupt,
    busy,
    label: error ? `Unload unavailable: ${error}` : unloading
      ? 'Unloading local models…' : interrupt ? 'This stops active local DSH work.' : success && !backends.some(item => item.state === 'parked' || item.checkpointCache)
        ? recent.mode === 'full' ? 'Fully unloaded · model RAM released' : 'Model unloaded · next request resumes or reloads' : states || 'Local models unavailable',
    error: !!error,
    title: `${error ? `${error} ` : ''}${warning}${interrupt ? ' This will stop active local DSH work.' : ''}`,
  }
}

export function mountUnload(React, slots, fetchImpl = fetch) {
  const h = React.createElement
  function UnloadControl({ sessionId, useSession, locked = false, reportFailure }) {
    const boundSessionId = useSession(value => value.sessionId)
    const [snapshot, setSnapshot] = React.useState(null)
    const [statusError, setStatusError] = React.useState(null)
    const [notice, setNotice] = React.useState(null)
    const [inFlight, setInFlight] = React.useState(false)
    const request = React.useRef(null)
    const mounted = React.useRef(false)
    const refresh = React.useRef(null)

    React.useEffect(() => {
      mounted.current = true
      let active = true
      let timer, controller, timeout
      const poll = async () => {
        clearTimeout(timer)
        controller?.abort()
        const current = new AbortController()
        controller = current
        clearTimeout(timeout)
        timeout = setTimeout(() => current.abort(), 8000)
        try {
          const data = await requestLocalModels(fetchImpl, { signal: current.signal })
          if (active && controller === current && !request.current) { setSnapshot(data); setStatusError(null) }
        } catch (error) {
          if (active && controller === current && !request.current) setStatusError(error?.message || 'Status unavailable. Retry shortly.')
        } finally {
          if (controller === current) {
            clearTimeout(timeout)
            if (active) timer = setTimeout(poll, pollIntervalMs)
          }
        }
      }
      refresh.current = poll
      void poll()
      return () => {
        active = false
        mounted.current = false
        refresh.current = null
        clearTimeout(timer)
        clearTimeout(timeout)
        controller?.abort()
        request.current?.abort()
      }
    }, [])

    React.useEffect(() => {
      if (!notice) return undefined
      const timer = setTimeout(() => setNotice(null), Math.max(0, notice.at + noticeDurationMs - Date.now()))
      return () => clearTimeout(timer)
    }, [notice])

    const view = unloadView(snapshot, { inFlight: !!inFlight, locked, notice, statusError })
    const unload = async (mode = 'normal') => {
      if (request.current || view.disabled) return
      const controller = new AbortController()
      request.current = controller
      setInFlight(mode)
      try {
        await requestLocalModels(fetchImpl, { unload: true, mode, interrupt: view.interrupt, sessionId: sessionId || boundSessionId, signal: controller.signal, csrfToken: snapshot?.csrfToken })
        if (mounted.current) {
          // Poll the actual backend state: normal Qwen unload may park weights in RAM.
          setNotice({ kind: 'success', mode, at: Date.now() })
          setStatusError(null)
        }
      } catch (error) {
        if (mounted.current) {
          const message = error?.message || 'Unload failed. Retry when idle.'
          setNotice({ kind: 'error', message, at: Date.now() })
          reportFailure?.(message)
        }
      } finally {
        if (request.current === controller) request.current = null
        if (mounted.current) { setInFlight(false); void refresh.current?.() }
      }
    }
    if (!view.visible) return null
    return h('div', {
      'data-maya-model-unload': true, 'aria-busy': view.busy, title: view.title,
      style: { display: 'flex', flexDirection: 'column', gap: 0, minWidth: 0,
        width: '100%', maxWidth: '100%', boxSizing: 'border-box',
        fontFamily: 'var(--dsw-font-family)',
        color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: '18px' },
    },
    ...['normal', 'full'].map(mode => h('button', { key: mode, type: 'button', role: 'menuitem', disabled: view.disabled,
      onClick: () => unload(mode),
      'aria-label': view.interrupt ? (mode === 'full' ? 'Stop local work and fully unload' : 'Stop local work and unload model') : mode === 'full' ? 'Fully unload — all local GPU backends; release model RAM' : 'Unload model — all local GPU backends; prepare for reload',
      'aria-busy': inFlight === mode,
      title: mode === 'full' ? 'Stop local engines and release model RAM. Next request cold loads the model.' : view.title,
      style: { font: 'inherit', fontSize: 13, lineHeight: '20px', textAlign: 'left',
        color: view.disabled ? 'var(--dsw-alias-label-dimmed)' : mode === 'full' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
        border: 0, borderRadius: 'var(--dsw-radius-md)', padding: '7px 8px', minHeight: 34,
        width: '100%', maxWidth: '100%', cursor: view.disabled ? 'default' : 'pointer' },
    }, inFlight === mode ? 'Unloading…' : view.interrupt
      ? (mode === 'full' ? 'Stop work & fully unload' : 'Stop work & unload')
      : mode === 'full' ? 'Fully unload · release RAM' : 'Unload model')),
    h('span', { role: 'status', 'aria-live': 'polite', style: { minWidth: 0, padding: '0 8px 4px',
      overflowWrap: 'anywhere', color: view.error ? 'var(--dsw-alias-state-error-primary)' : 'inherit' } }, view.label),
    h('style', null, '[data-maya-model-unload] button{background:transparent}[data-maya-model-unload] button:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}[data-maya-model-unload] button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}'))
  }
  slots.inject(unloadSlot, () => slots.register({
    name: unloadSlot, id: 'maya-model-unload', order: 100, label: 'Unload local GPU models',
  }, UnloadControl))
}
