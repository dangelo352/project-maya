import { randomUUID } from 'node:crypto'

const sameRoute = (left, right) => left?.provider === right?.provider && left?.model === right?.model
const parentId = agent => agent?.session.header.origin === 'subagent' ? agent.session.header.parentSession : undefined

function rootOf(agent, agents) {
  const seen = new Set()
  while (agent && parentId(agent)) {
    if (seen.has(agent.id)) return null
    seen.add(agent.id)
    agent = agents.get(parentId(agent))
  }
  return agent
}

export function installModelFamily(ctx, gate) {
  ctx.inject(['agents'], owner => {
    const agents = owner.agents
    const selections = new WeakMap()

    gate.checkRoute = (provider, sessionId, model) => {
      if (!sessionId) return
      const agent = agents.get(sessionId)
      const root = rootOf(agent, agents)
      const selected = root && (selections.get(root) ?? (root !== agent ? root.model.current() : null))
      if (!selected || !gate.backendFor(selected.provider) || sameRoute(selected, { provider, model })) return
      if (provider.endsWith('-compact') && gate.backendFor(provider) === gate.backendFor(selected.provider)) return
      throw new Error('This model request was superseded by the chat’s model switch.')
    }

    owner.on('agent/created', ({ agent }) => {
      const root = rootOf(agent, agents)
      if (!root || root === agent) return
      const selected = selections.get(root) ?? root.model.current()
      const before = agent.model.current()
      if (selected && before && gate.backendFor(selected.provider) && gate.backendFor(before.provider) && !sameRoute(before, selected)) {
        agent.model.select(selected)
      }
    })

    owner.on('session/event', (session, event) => {
      if (event.type !== 'model/selection' || session.header.origin === 'subagent') return
      const selected = event.data
      const root = agents.get(session.id)
      if (!root) return
      if (!gate.backendFor(selected.provider)) { selections.delete(root); return }
      const previous = selections.get(root) ?? session.requestHeader?.()?.config
      selections.set(root, selected)
      const affected = agents.list().filter(agent => {
        if (agent === root) return previous && !sameRoute(previous, selected)
        const current = agent.model.current()
        return current && gate.backendFor(current.provider) && !sameRoute(current, selected) && rootOf(agent, agents) === root
      })
      const resume = affected.filter(agent => agent.status === 'running')
      for (const agent of affected) if (agent !== root) agent.model.select(selected)
      for (const agent of resume) agent.cancel({ kind: 'hook', reason: 'local-model-switch' }, { keepInbox: true })
      gate.notify()
      for (const agent of resume) agent.followup({
        id: randomUUID(), role: 'user',
        source: { kind: 'local-model-switch', form: 'notice', summary: 'Resuming on the selected model' },
        content: [{ type: 'text', text: 'Resume the interrupted task from the saved conversation and tool results. Check the current state before retrying any interrupted action.' }],
      })
    })
  })
}
