import { beforeEach, expect, it } from 'vitest'

import { useAppStore } from '@/stores/app-store'
import { approvePendingDispatchPlan, rejectPendingDispatchPlan } from './offline'
import { revisePlan, startDemo } from './plan'
import { conversationId, coordinator, playback, type Scenario } from './playback'

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true)
  useAppStore.getState().setActiveConversation(conversationId)
})

function replay(scenario: Scenario, retest = false, revised = false) {
  const timeline = playback(scenario, revised, retest, '3 个渠道')
  for (const { event } of timeline.actions) useAppStore.getState().applyEvent(event)
  const store = useAppStore.getState()
  const messages = store.messageIdsByConv[conversationId].map(id => store.messages[id])
  return { messages, dispatch: store.dispatchesByRunId[coordinator], runs: store.runsByConv[conversationId], next: timeline.next }
}

it('applies both independent worker attempts before the final check', () => {
  const { dispatch, messages, runs } = replay('practice', false, true)
  expect(dispatch.taskStatus).toEqual({ frontend: 'complete', backend: 'complete', tester: 'complete' })
  expect(runs.frontend.finishedAt).toBeGreaterThan(runs.backend.startedAt)
  expect(runs.tester.startedAt).toBeGreaterThan(runs.backend.finishedAt!)
  expect(messages.every(row => row.status === 'complete')).toBe(true)
  expect(JSON.stringify(messages.at(-1)?.parts)).toContain('收藏')
})

it('requires a distinct retest after the failed shipping check and keeps the original evidence', () => {
  const first = replay('repair')
  expect(first.next).toBe('review')
  expect(first.dispatch.taskStatus.retest).toBe('pending')
  expect(first.runs.retest).toBeUndefined()
  const second = replay('repair', true)
  expect(second.dispatch.taskStatus.retest).toBe('complete')
  expect(second.messages[0].parts).toContainEqual(expect.objectContaining({ type: 'tool_result', isError: true }))
  expect(second.next).toBe('done')
  expect(second.runs[coordinator].status).toBe('complete')
})

it('uses the supplied sales summary in both the recorded output and the delivered message', () => {
  const { messages, runs } = replay('sales')
  expect(JSON.stringify(messages[0].parts)).toContain('3 个渠道')
  expect(JSON.stringify(messages.at(-1)?.parts)).toContain('3 个渠道')
  expect(Object.values(runs).every(run => run.status === 'complete')).toBe(true)
})

it('limits simulated decisions to the current conversation and revision', async () => {
  startDemo('sales')
  const current = () => useAppStore.getState().dispatchesByRunId[coordinator]
  const original = current().pendingPlanId!
  await expect(approvePendingDispatchPlan('another', original)).rejects.toThrow('已失效')
  revisePlan(original, 'sales', true)
  const revised = current().pendingPlanId!
  await expect(approvePendingDispatchPlan(conversationId, original)).rejects.toThrow('已失效')
  expect(current().plan[1].task).toContain('客单价计算过程')
  await rejectPendingDispatchPlan(conversationId, revised)
  expect(current().reviewStatus).toBe('rejected')
  await expect(approvePendingDispatchPlan(conversationId, revised)).rejects.toThrow('已失效')
  startDemo('sales')
  await expect(rejectPendingDispatchPlan(conversationId, original)).rejects.toThrow('已失效')
  await approvePendingDispatchPlan(conversationId, current().pendingPlanId!)
  expect(current().reviewStatus).toBe('approved')
})

it('adds the extra order to the revised repair only after approval', () => {
  const first = replay('repair', false, true)
  expect(first.dispatch.taskStatus.retest).toBe('pending')
  expect(JSON.stringify(first.messages)).not.toContain('PASS 50.00')
  const final = replay('repair', true, true)
  expect(JSON.stringify(final.messages)).toContain('PASS 50.00 → 8')
  expect(final.dispatch.taskStatus.retest).toBe('complete')
})
