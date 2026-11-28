export const name = 'dsh-step-override'
export const inject = []
export const ROUTE = '/api/dsh-step-override'

export function mayaCoordinationGuidance({ agent, scope, toolSet }, tools) {
  const provider = agent?.session?.requestHeader?.()?.config?.provider
  if (provider !== 'maya-local') return ''
  if (!tools.get('send_message', scope, toolSet) || !tools.get('wait_agent', scope, toolSet)) return ''
  return agent.session.header?.origin === 'subagent'
    ? 'Send one self-contained result to your parent with send_message, then end your turn. Queued means the parent will see it at its next model step.'
    : 'When waiting for subagent results, use wait_agent and let the tool step finish so queued child messages can reach your next model step. Avoid blocking shell waits or repeated polls.'
}

export function overrideStep(ctx, request) {
  const agent = ctx.agents.get(request.sessionId)
  if (!agent) throw new Error('Session is not attached.')
  const goals = ctx.get('goals') || agent.ctx.get('goals')
  const goal = goals?.get(agent)
  if (request.inspect === true) return { accepted: true, inspection: true, goalPhase: goal?.phase || null, goalActivation: goal?.activation || null }
  const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
  const message = pending.find(item => request.itemId ? item.id === request.itemId
    : request.requestId && item.source?.rpcId === request.requestId)
  if (!message || message.source?.kind !== 'user') throw new Error('Message has already been consumed; no step was interrupted.')
  // Refresh continuation authority before aborting. The goal driver's old
  // attempt is revision-fenced, so it cannot pause this newly armed revision.
  if (goal?.phase === 'active' && goal.activation === 'armed') {
    if (goal.roundsStarted >= goal.maxGoalRounds) throw new Error('Goal round limit reached; no step was interrupted.')
    goals.disarm(agent)
    goals.resume(agent, { id: goal.id, revision: goal.revision })
  }
  // Maintenance can own the agent while its public status says "idle".
  // Native cancel is a no-op at true idle, and preserves unrelated queued work.
  agent.cancel({ kind: 'hook', reason: 'user-step-override' }, { keepInbox: true })
  agent.inbox.remove(message.id)
  agent.followup(message)
  const position = agent.inbox.nextTurn.findIndex(item => item.id === message.id)
  if (position > 0 && typeof agent.inbox.prepend === 'function') {
    // Same Host turn: promote the original item without waking twice.
    agent.inbox.remove(message.id)
    agent.inbox.prepend('next-turn', message)
  }
  return {
    accepted: true, messageId: message.id, goalPreserved: goal?.phase === 'active',
    pending: agent.inbox.nextTurn.some(item => item.id === message.id),
  }
}

export function apply(ctx) {
  ctx.inject(['systemPrompt', 'tools'], owner => {
    owner.systemPrompt.context({
      name: 'maya-subagent-inbox-guidance',
      order: owner.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
      interpolate: false,
      text: input => mayaCoordinationGuidance(input, owner.tools),
    })
  })
  ctx.inject(['agents', 'connection'], owner => {
    owner.effect(() => owner.connection.fetch.register({
      path: ROUTE, methods: ['POST'], requestBody: 'buffered',
      fetch: async request => {
        try {
          const data = await request.json()
          if (typeof data.sessionId !== 'string' || (!data.itemId && !data.requestId)) {
            return Response.json({error:'Missing session or pending message identity.'}, {status:400})
          }
          return Response.json(overrideStep(owner, data), {headers:{'cache-control':'no-store'}})
        } catch(error) { return Response.json({error:error.message}, {status:409}) }
      },
    }), 'Goal-preserving step override')
  })
}
export default apply
