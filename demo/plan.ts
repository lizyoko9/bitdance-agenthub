import { useAppStore } from '@/stores/app-store'
import { agents, conversationId, coordinator, planFor, type Scenario } from './playback'

let nextReview = 0

export function startDemo(scenario: Scenario) {
  useAppStore.setState(useAppStore.getInitialState(), true)
  const store = useAppStore.getState()
  store.setActiveConversation(conversationId)
  store.setAgents(Object.values(agents).map(agent => ({
    ...agent, avatar: '', description: '', capabilities: [], systemPrompt: '', adapterName: 'mock',
    modelProvider: null, modelId: null, apiBaseUrl: null, apiKey: null, toolNames: [], skillIds: [],
    isolatedProjectEdit: null, isBuiltin: false, isOrchestrator: agent.id === coordinator,
    supportsVision: false, createdAt: 0,
  })))
  presentPlan(scenario, false)
}

function presentPlan(scenario: Scenario, revised: boolean) {
  // The scripted timeline starts at zero. Wall-clock timestamps would invalidate its events.
  useAppStore.getState().applyEvent({
    type: 'dispatch.plan.pending', timestamp: 0, conversationId,
    pendingPlan: {
      id: 'demo-plan-' + ++nextReview, conversationId, runId: coordinator, agentId: coordinator,
      plan: planFor(scenario, revised), createdAt: 0,
    },
  })
}

export function resolvePlan(id: string, pendingId: string, decision: 'approve' | 'reject' | 'revise') {
  const store = useAppStore.getState()
  const current = store.dispatchesByRunId[coordinator]
  if (id !== conversationId || current?.reviewStatus !== 'pending' || current.pendingPlanId !== pendingId) {
    throw new Error('这份演示计划已失效，请重新体验。')
  }
  store.applyEvent({
    type: 'dispatch.plan.resolved', conversationId, runId: coordinator, pendingId,
    approved: decision === 'approve', revising: decision === 'revise', timestamp: 0,
  })
}

export function revisePlan(id: string, scenario: Scenario, revised: boolean) {
  resolvePlan(conversationId, id, 'revise')
  presentPlan(scenario, revised)
}
