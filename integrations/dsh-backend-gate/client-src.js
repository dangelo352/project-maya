const POLL_MS = 1100
const ROUTE = '/api/dsh-model-switch-status'

const phaseLabels = {
  waiting: 'Preparing model switch',
  'waiting-for-active-request': 'Waiting for active DSH work',
  'checking-existing-models': 'Checking GPU model state',
  'checking-selected-backend': 'Checking selected model',
  unloading: 'Releasing current model from GPU',
  loading: 'Loading selected model',
  ready: 'Model is ready',
  error: 'Model switch failed',
  serving: 'Model ready',
  'status-unavailable': 'Waiting for backend status - no engine reading available',
}

function elapsedLabel(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function statusUrl(sessionId) {
  return `${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`
}

export function showSessionStatus(snapshot, sessionId, running) {
  return snapshot?.sessionId === sessionId && (!snapshot.observed || running)
}

// A global engine observation is useful even when its owning conversation differs.
export function observedSnapshot(data, sessionId, measured, now = Date.now()) {
  if (data?.sessionId === sessionId) return data
  const state = data?.backendStatus?.state
  const phase = state === 'loading' ? 'loading' : state === 'ready' ? 'serving'
    : !state && measured && measured.state !== 'unavailable' ? 'serving' : 'status-unavailable'
  return {
    sessionId, backend: data?.backend || 'local', model: data?.model || 'Local inference engine',
    backendStatus: data?.backendStatus,
    phase,
    observed: true, startedAt: now, updatedAt: now,
  }
}

export function requestProgressLabel(snapshot, rate) {
  if (snapshot?.statusUnavailable) return null
  const activity = snapshot?.scopedActivity ? snapshot.backendStatus?.activity : null
  if (snapshot?.requestStage === 'generating' || activity?.state === 'generating') {
    return snapshot.scopedActivity && rate?.state === 'live' && Number.isFinite(rate.tps) && rate.tps > 0
      ? `Generating · ${rate.tps.toFixed(1)} TPS` : 'Generating'
  }
  if (snapshot?.requestStage === 'queued') return 'Queued at model server'
  if (snapshot?.requestStage === 'processing-prompt') return 'Processing prompt · waiting for first token'
  if (snapshot?.requestStage === 'awaiting-output') return 'Waiting for first output'
  return null
}

export function prefillView(snapshot) {
  const activity = snapshot?.backendStatus?.activity
  if (snapshot?.statusUnavailable || activity?.state !== 'reading') return null
  const processed = activity.prompt_read
  const total = activity.prompt_total
  const valid = Number.isFinite(processed) && Number.isFinite(total)
    && processed >= 0 && total > 0 && processed <= total
  const rate = activity.prefill_tok_s_mean
  const tokensPerSecond = Number.isFinite(rate) && rate > 0 ? rate : null
  const eta = valid && tokensPerSecond !== null ? (total - processed) / tokensPerSecond : null
  const etaSeconds = Number.isFinite(eta) ? Math.ceil(eta) : null
  const compactCount = value => value >= 1000 ? `${Math.round(value / 1000)}K` : String(value)
  return {
    processed: valid ? processed : null, total: valid ? total : null,
    percent: valid ? processed / total * 100 : null, etaSeconds, tokensPerSecond,
    label: `Prefill ${valid ? `${compactCount(processed)} / ${compactCount(total)}` : '- progress unavailable'}${etaSeconds === null ? '' : ` - ETA ${elapsedLabel(etaSeconds * 1000)}`}`,
    title: `${valid ? `Prefill ${processed} / ${total} tokens. ` : ''}Engine activity is shared across sessions.`,
  }
}

export function compactionProgress(phase, snapshot, rate) {
  if (phase === 'saving-summary') return { label: 'Saving conversation summary' }
  if (snapshot?.scopedStream && !snapshot.statusUnavailable) {
    return { label: snapshot.requestStage === 'generating'
      ? 'Compacting · writing summary' : 'Compacting · waiting for model' }
  }
  if (snapshot?.scopedActivity !== true || snapshot.statusUnavailable) {
    return { label: 'Compacting · waiting for summary progress' }
  }
  const prefill = prefillView(snapshot)
  if (prefill) {
    const percent = prefill.percent === null ? '' : ` · ${prefill.percent.toFixed(1)}%`
    const speed = prefill.tokensPerSecond === null ? '' : ` · ${Math.round(prefill.tokensPerSecond).toLocaleString('en-US')} tok/s prefill`
    return { prefill, label: `Compacting${percent}${speed}` + prefill.label.replace(/^Prefill/, ' · reading') }
  }
  if (snapshot.requestStage === 'processing-prompt') return { label: 'Compacting · reading conversation' }
  const activity = snapshot.backendStatus?.activity
  const generating = activity?.state === 'generating' || snapshot.requestStage === 'generating'
  const tps = rate?.state === 'live' && Number.isFinite(rate.tps) && rate.tps > 0 ? rate.tps : null
  if (generating || (!activity && !snapshot.requestStage && tps !== null)) {
    const count = Number.isFinite(activity?.generated) ? ` · ${activity.generated.toLocaleString('en-US')} tokens` : ''
    return { label: `Compacting · writing summary${count}${tps === null ? '' : ` · ${tps.toFixed(1)} TPS`}` }
  }
  return { label: 'Compacting · preparing summary' }
}

export function canStopForSwitch(snapshot, sessionId) {
  return snapshot?.sessionId === sessionId
    && snapshot?.phase === 'waiting-for-active-request'
    && Array.isArray(snapshot.blockingSessionIds)
    && snapshot.blockingSessionIds.length > 0
}

function backendDetail(snapshot) {
  const state = snapshot?.backendStatus?.state
  if (state === 'loading') return 'Backend reports that weights are loading.'
  if (state === 'unloaded') return 'Backend confirms the model is not resident yet.'
  if (state === 'ready') return 'Backend confirms the model is loaded and ready.'
  if (state === 'sleeping') return 'Backend reports the model is asleep; waking it now.'
  if (state === 'error') return snapshot.backendStatus.error || 'Backend reported a load error.'
  return 'Waiting for the local backend status endpoint.'
}

export function compactionLifecycle(entries) {
  const open = new Map()
  let finished = null
  for (const entry of entries || []) {
    const event = entry.event || entry
    if (event.type === 'turn/start' || (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted')) open.clear()
    const id = event.data?.compactionId
    if (event.type === 'compaction/start' && id) {
      open.set(id, {id, phase:'compacting', startedAt:event.time})
    } else if (event.type === 'compaction/summary' && open.has(id)) {
      open.set(id, {...open.get(id),phase:'saving-summary'})
    } else if (event.type === 'compaction/end' && open.has(id)) {
      finished = {...open.get(id),phase:event.data.error ? 'compaction-error' : 'compacted',finishedAt:event.time}
      open.delete(id)
    }
  }
  return [...open.values()].at(-1) || finished
}

export function mount(React, slots, remoteSession, fetchImpl = fetch, sessions) {
  const h = React.createElement

  function SwitchCard({ sessionId, useSession }) {
    const running = useSession(value => value.running)
    const [compaction, setCompaction] = React.useState(null)
    const [clock, setClock] = React.useState(Date.now())
    const [rate, setRate] = React.useState(null)
    const [snapshot, setSnapshot] = React.useState(null)
    const [elapsed, setElapsed] = React.useState(0)
    const [cancelState, setCancelState] = React.useState('idle')

    React.useEffect(() => {
      const source = sessions?.binding(sessionId)?.eventSource
      if (!source) return undefined
      const update = () => {
        const next = compactionLifecycle(source.getSnapshot().entries)
        setCompaction(previous => previous?.id === next?.id && previous?.phase === next?.phase ? previous : next)
      }
      update()
      const unsubscribe = source.subscribe(update)
      const timer = setInterval(() => setClock(Date.now()), 1000)
      return () => { unsubscribe(); clearInterval(timer) }
    }, [sessionId])

    React.useEffect(() => {
      if (!sessionId) { setSnapshot(null); return undefined }
      let active = true
      let timer
      let controller
      let requestTimeout
      const poll = async () => {
        controller = new AbortController()
        requestTimeout = setTimeout(() => controller?.abort(), 5000)
        try {
          const response = await fetchImpl(statusUrl(sessionId), {
            cache: 'no-store', signal: controller.signal,
          })
          if (!response.ok) throw new Error(`status endpoint returned HTTP ${response.status}`)
          let data = await response.json()
          if (!data || data.sessionId !== sessionId) {
            try {
              const global = await fetchImpl(ROUTE, { cache: 'no-store', signal: controller.signal })
              if (global.ok) data = await global.json() || data
            } catch { /* Preserve any scoped observation if the shared status is unavailable. */ }
          }
          let measured = null
          try {
            const r = await fetchImpl('/api/dsh-server-tps', { cache: 'no-store', signal: controller.signal })
            if (r.ok) measured = await r.json()
          } catch { /* Never substitute an estimated TPS for a missing engine sample. */ }
          if (active) {
            setRate(measured)
            setSnapshot(observedSnapshot(data, sessionId, measured))
            if (!data || data.sessionId !== sessionId || ['ready', 'error'].includes(data.phase)) {
              setCancelState('idle')
            }
          }
        } catch {
          if (active) setRate(null)
          if (active) setSnapshot(previous => previous?.sessionId === sessionId
            ? { ...previous, statusUnavailable: true } : null)
        } finally {
          clearTimeout(requestTimeout)
          requestTimeout = undefined
          controller = undefined
          if (active) timer = setTimeout(poll, POLL_MS)
        }
      }
      void poll()
      return () => { active = false; clearTimeout(timer); clearTimeout(requestTimeout); controller?.abort() }
    }, [sessionId])

    React.useEffect(() => {
      if (!snapshot) return undefined
      const tick = () => setElapsed(Math.max(0, Date.now() - snapshot.startedAt))
      tick()
      const timer = setInterval(tick, 1000)
      return () => clearInterval(timer)
    }, [snapshot?.sessionId, snapshot?.startedAt])

    React.useEffect(() => { setCancelState('idle') }, [snapshot?.startedAt])

    const compacting = compaction && ['compacting', 'saving-summary'].includes(compaction.phase)
    const recentCompaction = compaction?.finishedAt && clock - compaction.finishedAt < 5000
    const progress = compacting ? compactionProgress(compaction.phase, snapshot, rate) : null
    const prefill = compacting ? progress.prefill : running && !recentCompaction ? prefillView(snapshot) : null
    const visible = prefill || compacting || recentCompaction || showSessionStatus(snapshot, sessionId, running)
    if (!visible) return null

    const status = snapshot || {}
    const phase = compacting || recentCompaction ? compaction.phase : prefill ? 'prefill' : status.phase
    const serving = phase === 'serving'
    const done = phase === 'ready' || serving || phase === 'compacted'
    const failed = phase === 'error' || phase === 'compaction-error'
    const waiting = phase === 'waiting-for-active-request'
    const blockers = [...new Set(status.blockingSessionIds || [])]
    const modelName = status.model || status.backend || 'Local model'
    const trackStyle = {
      height: 5, borderRadius: 99, overflow: 'hidden',
      background: 'var(--bg-soft, rgba(127,127,127,.2))',
      marginTop: 11,
    }
    const fillStyle = {
      height: '100%', width: done ? '100%' : failed ? '100%' : '38%',
      borderRadius: 99,
      background: failed ? 'var(--danger, #ef6262)' : 'var(--dsw-alias-state-business-primary)',
      transformOrigin: 'left center',
      animation: done || failed ? 'none' : 'maya-switch-travel 1.45s ease-in-out infinite',
      transition: 'width .28s ease',
    }

    const stopAndSwitch = async () => {
      if (cancelState !== 'idle' || blockers.length === 0) return
      setCancelState('stopping')
      try {
        const results = await Promise.all(blockers.map(id => remoteSession.cancel({ sessionId: id })))
        const failure = results.find(result => result?.ok === false)
        setCancelState(failure ? `failed:${failure.error?.message || 'DSH refused the stop request'}` : 'sent')
      } catch (error) {
        setCancelState(`failed:${error?.message || 'Could not contact DSH'}`)
      }
    }

    const textColor = failed ? 'var(--danger, #ef6262)' : 'var(--dsw-alias-label-primary)'
    const requestLabel = running && (serving || phase === 'ready') ? requestProgressLabel(status, rate) : null
    const phaseLabel = compacting ? progress.label : phase === 'compacted' ? 'Compaction finished'
      : phase === 'compaction-error' ? 'Compaction failed' : prefill ? prefill.label
        : requestLabel || phaseLabels[phase] || 'Waiting for backend status'
    const duration = compaction && (compacting || recentCompaction) ? (compaction.finishedAt || clock) - compaction.startedAt : done || failed ? Math.max(0, (status.finishedAt || Date.now()) - (status.startedAt || Date.now())) : elapsed

    return h('div', {
      'data-maya-model-switch': phase, role: 'status', 'aria-live': 'polite',
      title: compacting ? phaseLabel : status.error || prefill?.title || `${phaseLabel}. Engine token readings are shared across sessions.`,
      style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 22,
        width: '100%', maxWidth: 'var(--dsh-composer-card-max-width)', boxSizing: 'border-box',
        padding: '0 12px', margin: '0 auto 3px', fontFamily: 'var(--dsw-font-family)',
        color: failed ? 'var(--dsw-alias-state-danger, #c33)' : 'var(--dsw-alias-label-secondary)',
        fontSize: 12, lineHeight: '20px',
      },
    },
      h('style', null, '[data-chat-running]{display:none!important}@keyframes maya-switch-travel{0%{transform:translateX(-110%)}100%{transform:translateX(285%)}}@media(prefers-reduced-motion:reduce){[data-maya-model-switch] i{animation:none!important}}'),
      prefill?.percent != null ? h('span', {
        role: 'progressbar', 'aria-label': compacting ? 'Compaction prefill' : 'Prefill - shared engine',
        'aria-valuemin': 0, 'aria-valuemax': prefill.total, 'aria-valuenow': prefill.processed,
        'aria-valuetext': compacting ? phaseLabel : `${prefill.processed} / ${prefill.total} tokens`,
        style: { width: 42, height: 3, borderRadius: 4, overflow: 'hidden', flex: '0 0 auto', background: 'var(--dsw-alias-border-l2)' },
      }, h('i', { style: { display: 'block', width: `${prefill.percent}%`, height: '100%', background: 'var(--dsw-alias-state-business-primary)' } }))
        : (!prefill || compacting) && !done && !failed ? h('span', {
          role: 'progressbar', 'aria-label': phaseLabel,
          style: { width: 42, height: 3, borderRadius: 4, overflow: 'hidden', flex: '0 0 auto', background: 'var(--dsw-alias-border-l2)' },
        }, h('i', { style: { display: 'block', width: '38%', height: '100%', background: 'var(--dsw-alias-state-business-primary)', animation: 'maya-switch-travel 1.45s ease-in-out infinite' } })) : null,
      h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        !compacting && status.error ? `Load failed: ${status.error}` : phaseLabel),
      (compacting || !status.observed) ? h('span', { style: { marginLeft: 'auto', flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' } }, elapsedLabel(compacting ? clock - compaction.startedAt : duration)) : null,
    )
  }

  slots.inject('conversation.input.dock', () => slots.register({
    name: 'conversation.input.dock', id: 'maya-model-switch-card', order: -20,
    label: 'Live local-model switch status',
  }, SwitchCard))
}

export const pollIntervalMs = POLL_MS
