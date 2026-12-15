import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'

import { DispatchPlanCard } from '@/components/dispatch-plan-card'
import type { MessageRow } from '@/db/schema'
import { encodeMessageHistoryCursor, type MessageHistoryPage } from '@/shared/message-history'
import type { DispatchPlanItem } from '@/shared/types'

import {
  selectDetachedRecoveredPlan, selectDispatchForMessage, selectPendingPlanReview, useAppStore, usePendingPlanReviewForConversation,
} from './app-store'

const PLAN: DispatchPlanItem[] = [
  {
    id: 'task_frontend',
    agentId: 'ag_frontend',
    task: '实现页面调整',
  },
]

function resetStore(): void {
  useAppStore.setState({
    conversations: {},
    agents: {},
    messages: {},
    artifacts: {},
    messageIdsByConv: {},
    messageHistoryByConv: {},
    messageHistoryRecency: [],
    messageHistoryLiveIdsByConv: {},
    messageHistoryMutationsByConv: {},
    runsByConv: {},
    dispatchesByRunId: {},
    activeConversationId: null,
    previewArtifactId: null,
    fileExplorerOpen: false,
    openFilesByConv: {},
    activeTabByConv: {},
    replyTargetByConv: {},
    replyMessagePreviewByConv: {},
    pendingQuoteForInput: null,
    pendingAttachmentsByConv: {},
    pendingWritesByConv: {},
    pendingBashCommandsByConv: {},
    pendingQuestionsByConv: {},
    unreadByConv: {},
    mobileSidebarOpen: false,
    highlightedMessageId: null,
    streamConnected: false,
  })
}

function agentMessage(id: string, runId: string, createdAt: number): MessageRow {
  return {
    id,
    conversationId: 'conv_1',
    role: 'agent',
    agentId: 'ag_orchestrator',
    parts: [],
    status: 'complete',
    parentMessageId: null,
    mentionedAgentIds: [],
    runId,
    usage: null,
    createdAt,
  }
}

function historyPage(messages: MessageRow[], fields: Partial<MessageHistoryPage> = {}): MessageHistoryPage {
  return {
    messages, eventId: 'boot-10', olderCursor: null, newerCursor: null, latestUserMessageId: null,
    latestAgentMessageId: messages.at(-1)?.id ?? null, ...fields,
  }
}

describe('bounded message history', () => {
  beforeEach(resetStore)

  it('refreshes an otherwise identical file receipt when only its source checks change', () => {
    const store = useAppStore.getState()
    const receipt: MessageRow = { ...agentMessage('receipt', 'run', 1), role: 'system', agentId: null,
      parts: [{ type: 'file_delivery_checks', checks: [] }] }
    const checked: MessageRow = { ...receipt, parts: [{ type: 'file_delivery_checks', checks: [],
      advisory: { origin: 'agent', status: 'unverified', checks: [], reason: '来源发生变化。' } }] }
    store.setMessagesForConversation('conv_1', [receipt])
    store.setMessagesForConversation('conv_1', [checked])
    expect(useAppStore.getState().messages.receipt.parts).toEqual(checked.parts)
    store.setMessagesForConversation('conv_1', [receipt])
    expect(useAppStore.getState().messages.receipt.parts).toEqual(receipt.parts)
  })

  it('evicts settled rows and metadata for the least recent inactive room while preserving local and live work', () => {
    const store = useAppStore.getState()
    for (const [index, conversationId] of ['conv_1', 'conv_2', 'conv_3', 'conv_4'].entries()) {
      store.setActiveConversation(conversationId)
      const message = { ...agentMessage(`msg_${index}`, 'settled', index), conversationId }
      store.setMessageHistoryPage(conversationId, historyPage([message]))
      if (index === 0) {
        store.upsertMessage({ ...message, id: 'msg_live', status: 'streaming' })
        store.addLocalUserMessage({ tempId: 'temp_1', conversationId, content: 'pending', mentionedAgentIds: [] })
        store.setReplyTarget(conversationId, 'msg_0')
      }
    }
    const state = useAppStore.getState()
    expect(state.messageHistoryRecency).toEqual(['conv_4', 'conv_3', 'conv_2'])
    expect(state.messageHistoryByConv.conv_1).toBeUndefined()
    expect(state.messageIdsByConv.conv_1).toBeUndefined()
    expect(state.messages.msg_0).toBeUndefined()
    expect(state.messages.msg_live?.status).toBe('streaming')
    expect(state.messages.temp_1).toBeDefined()
    expect(state.replyTargetByConv.conv_1).toBe('msg_0')
    expect(state.replyMessagePreviewByConv.conv_1?.id).toBe('msg_0')
    store.setMessageHistoryPage('conv_1', historyPage([agentMessage('stale_response', 'stale', 99)]))
    expect(useAppStore.getState().messages.stale_response).toBeUndefined()
    store.applyEvent({ type: 'message.end', timestamp: 100, conversationId: 'conv_1', messageId: 'msg_live' })
    expect(useAppStore.getState().messages.msg_live).toBeUndefined()
  })

  it('retains a contiguous older window, does not append across a live gap, and returns to latest', () => {
    const store = useAppStore.getState()
    const rows = Array.from({ length: 251 }, (_, index) => agentMessage(`msg_${index}`, 'run', index))
    store.setActiveConversation('conv_1')
    store.setMessageHistoryPage('conv_1', historyPage(rows.slice(100, 230), {
      olderCursor: encodeMessageHistoryCursor(rows[100]),
    }))
    store.setMessageHistoryPage('conv_1', historyPage(rows.slice(0, 101), {
      newerCursor: encodeMessageHistoryCursor(rows[100]), latestAgentMessageId: 'msg_229',
    }), 'older')
    expect(useAppStore.getState().messageIdsByConv.conv_1).toEqual(rows.slice(0, 200).map(row => row.id))
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.newerCursor).toBe(encodeMessageHistoryCursor(rows[199]))
    expect(useAppStore.getState().messages.msg_229).toBeUndefined()

    store.applyEvent({ type: 'message.start', timestamp: 250, conversationId: 'conv_1',
      messageId: 'msg_250', agentId: 'agent', runId: 'latest_run' })
    expect(useAppStore.getState().messageIdsByConv.conv_1).not.toContain('msg_250')
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.latestAgentMessageId).toBe('msg_250')
    expect(useAppStore.getState().messages.msg_250?.status).toBe('streaming')
    store.setMessageHistoryPage('conv_1', historyPage(rows.slice(199, 250)), 'newer')
    expect(useAppStore.getState().messageIdsByConv.conv_1).toEqual(rows.slice(50).map(row => row.id))
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.newerCursor).toBeNull()
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.latestAgentMessageId).toBe('msg_250')
    expect(useAppStore.getState().messages.msg_0).toBeUndefined()
  })

  it('reconciles latest action eligibility after regenerate removes a response and then starts its replacement', () => {
    const store = useAppStore.getState()
    const first = agentMessage('msg_first', 'run_first', 1)
    const old = agentMessage('msg_old', 'run_old', 2)
    store.setActiveConversation('conv_1')
    store.setMessageHistoryPage('conv_1', historyPage([first, old]))
    store.applyEvent({ type: 'message.removed', conversationId: 'conv_1', messageIds: [old.id], artifactIds: [], timestamp: 3 })
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.latestAgentMessageId).toBe(first.id)
    store.applyEvent({ type: 'message.start', conversationId: 'conv_1', timestamp: 4,
      messageId: 'msg_replacement', agentId: 'agent', runId: 'run_replacement' })
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.latestAgentMessageId).toBe('msg_replacement')
  })

  it('rebases a delayed latest snapshot without overwriting newer deltas or resurrecting deleted rows', () => {
    const store = useAppStore.getState()
    const streaming: MessageRow = { ...agentMessage('msg_stream', 'run_stream', 33), status: 'streaming',
      parts: [{ type: 'text', content: 'prefix' }] }
    const removed = agentMessage('msg_removed', 'run_removed', 34)
    const stalePage = historyPage([streaming, removed], { eventId: 'boot-20' })
    store.setActiveConversation('conv_1')
    store.setMessageHistoryPage('conv_1', stalePage)
    store.applyEvent({ type: 'part.delta', messageId: streaming.id, conversationId: 'conv_1', timestamp: 35,
      partIndex: 0, delta: { type: 'text.append', text: ' + delta' } }, 'boot-21')
    store.applyEvent({ type: 'message.end', messageId: streaming.id, conversationId: 'conv_1', timestamp: 36 }, 'boot-22')
    store.applyEvent({ type: 'message.removed', messageIds: [removed.id], artifactIds: [],
      conversationId: 'conv_1', timestamp: 37 }, 'boot-23')
    expect(store.setMessageHistoryPage('conv_1', stalePage)).toBe(true)
    expect(useAppStore.getState().messages.msg_stream).toMatchObject({
      status: 'complete', parts: [{ type: 'text', content: 'prefix + delta' }],
    })
    expect(useAppStore.getState().messages.msg_removed).toBeUndefined()
    expect(useAppStore.getState().messageIdsByConv.conv_1).toEqual([streaming.id])
    expect(useAppStore.getState().messageHistoryByConv.conv_1?.latestAgentMessageId).toBe(streaming.id)
  })

  it('rejects pages older than the accepted recovery snapshot, even across server boots', () => {
    const store = useAppStore.getState()
    store.setActiveConversation('conv_1')
    const before = agentMessage('msg_previous', 'run', 101)
    const after = agentMessage('msg_restored', 'run', 102)
    const previous = historyPage([before], { eventId: 'oldboot-42' })
    const authoritative = historyPage([after], { eventId: 'newboot-5' })
    store.setMessageHistoryPage('conv_1', previous)
    store.resetForStreamResync()
    expect(store.setMessageHistoryPage('conv_1', authoritative)).toBe(true)
    expect(store.setMessageHistoryPage('conv_1', previous)).toBe(false)
    expect(store.setMessageHistoryPage('conv_1', { ...previous, eventId: 'newboot-3' })).toBe(false)
    expect(useAppStore.getState().messageIdsByConv.conv_1).toEqual([after.id])
  })
})

describe('app-store dispatch plan binding', () => {
  beforeEach(() => {
    resetStore()
  })

  const base = { conversationId: 'conv_1', runId: 'run_orch', plan: PLAN }
  const child = { conversationId: base.conversationId, parentRunId: base.runId, taskId: PLAN[0].id, agentId: PLAN[0].agentId }
  const pending = { ...base, agentId: 'ag_orchestrator', id: 'pdp_1', createdAt: 1 }
  const current = () => useAppStore.getState().dispatchesByRunId[base.runId]
  const start = (childRunId: string, timestamp: number) =>
    useAppStore.getState().applyEvent({ ...child, type: 'dispatch.start', childRunId, timestamp })

  it('selects the clicked pending plan only in its own conversation', () => {
    const store = useAppStore.getState()
    store.setPendingDispatchPlansForConversation(base.conversationId, [
      pending, { ...pending, runId: 'run_other', id: 'pdp_2' },
    ])
    const state = useAppStore.getState()
    expect(selectPendingPlanReview(state, base.conversationId)?.planId).toBe(pending.id)
    expect(selectPendingPlanReview(state, base.conversationId, 'pdp_2')?.runId).toBe('run_other')
    expect(selectPendingPlanReview(state, 'other', 'pdp_2')).toBeNull()
    store.setPendingDispatchPlansForConversation(base.conversationId, [pending])
    expect(selectPendingPlanReview(useAppStore.getState(), base.conversationId, 'pdp_2')?.planId).toBe(pending.id)
  })

  function renderCard() {
    const initial = useAppStore.getInitialState()
    const saved = { ...initial }
    Object.assign(initial, useAppStore.getState())
    function Probe() {
      const review = usePendingPlanReviewForConversation(base.conversationId)
      return createElement('article', { 'data-review': review?.planId },
        createElement(DispatchPlanCard, { conversationId: base.conversationId, dispatch: current() }))
    }
    try {
      return renderToStaticMarkup(createElement(Probe))
    } finally {
      Object.assign(initial, saved)
    }
  }

  it('shows a recovered plan after reload and handles revision without an in-memory run', () => {
    const store = useAppStore.getState()
    store.setPendingDispatchPlansForConversation(base.conversationId, [{ ...pending, recovered: true }])
    expect(selectDetachedRecoveredPlan(useAppStore.getState(), base.conversationId)).toBe(current())
    expect(selectDetachedRecoveredPlan(useAppStore.getState(), 'other')).toBeUndefined()
    store.setMessageHistoryPage(base.conversationId, historyPage([
      agentMessage('older', base.runId, 1), agentMessage('latest', base.runId, 2),
    ]))
    expect(current().messageId).toBe('latest')
    expect(selectDetachedRecoveredPlan(useAppStore.getState(), base.conversationId)).toBeUndefined()
    expect(renderCard()).toContain('服务重启后已恢复')
    expect(renderCard()).toContain('data-review="pdp_1"')
    const beforeFetch = useAppStore.getState().dispatchesByRunId
    store.applyEvent({ ...base, type: 'dispatch.plan.resolved', pendingId: pending.id, approved: false, revising: true, timestamp: 3 })
    store.applyEvent({ type: 'dispatch.plan.pending', conversationId: base.conversationId, timestamp: 4,
      pendingPlan: { ...pending, id: 'pdp_2', createdAt: 4 } })
    store.applyEvent({ ...base, type: 'dispatch.plan.resolved', pendingId: pending.id, approved: false, timestamp: 5 })
    store.setPendingDispatchPlansForConversation(base.conversationId, [], beforeFetch)
    expect(renderCard()).toContain('data-review="pdp_2"')
    expect(renderCard()).not.toContain('服务重启后已恢复')
    store.setPendingDispatchPlansForConversation('other', [])
    expect(current().pendingPlanId).toBe('pdp_2')
    store.setPendingDispatchPlansForConversation(base.conversationId, [])
    expect(current()).toBeUndefined()
  })

  it('counts attempts once, keeps bounded reasons and ignores old child results even after replanning', () => {
    const store = useAppStore.getState()
    store.applyEvent({ ...base, type: 'dispatch.plan', timestamp: 1 })
    start('a', 2)
    start('a', 2)
    const end = { ...child, type: 'dispatch.end' as const, childRunId: 'a', status: 'failed' as const, timestamp: 3,
      error: 'verify\nfailed <code>' + 'x'.repeat(500) }
    store.applyEvent(end)
    expect(current().taskReasons?.[child.taskId]).toHaveLength(240)
    expect(renderCard()).toContain('verify failed &lt;code&gt;')
    start('a', 3)
    expect(current().taskStatus[child.taskId]).toBe('failed')
    start('b', 4)
    start('a', 5)
    store.applyEvent({ ...end, timestamp: 6 })
    expect(current().taskStatus[child.taskId]).toBe('running')
    expect(current().taskReasons?.[child.taskId]).toBeUndefined()
    expect(renderCard()).toContain('第 2 次尝试')
    store.applyEvent({ ...end, parentRunId: 'legacy', childRunId: 'b', timestamp: 7 })
    expect(current().taskStatus[child.taskId]).toBe('failed')
    store.applyEvent({ ...base, type: 'dispatch.plan', timestamp: 8 })
    store.applyEvent({ ...end, timestamp: 9 })
    expect(current().taskStatus[child.taskId]).toBe('pending')
    expect(current().taskReasons?.[child.taskId]).toBeUndefined()
    start('c', 10)
    expect(renderCard()).toContain('第 1 次尝试')
  })

  it('reports questions for the current attempt, lost state and skipped dependencies without a child run', () => {
    const store = useAppStore.getState()
    const plan = [...PLAN, { ...PLAN[0], id: 'next', dependsOn: [child.taskId] }]
    store.applyEvent({ ...base, plan, type: 'dispatch.plan', timestamp: 1 })
    start('a', 2)
    store.setPendingQuestionsForConversation(base.conversationId, [{
      conversationId: base.conversationId, agentId: child.agentId, runId: 'a', id: 'question', questions: [], createdAt: 3,
    }])
    expect(renderCard()).toContain('等待你回答问题')
    expect(renderCard()).toContain('等待第 1 项完成')
    start('b', 4)
    expect(renderCard()).not.toContain('等待你回答问题')
    store.resetForStreamResync()
    expect(renderCard()).toContain('尚未收到这一步的最新状态')
    store.applyEvent({ ...child, type: 'dispatch.end', childRunId: 'b', status: 'failed', timestamp: 5, error: '构建失败' })
    store.applyEvent({ ...child, type: 'dispatch.end', taskId: 'next', status: 'skipped', timestamp: 6, error: '缺少上游文件' })
    expect(renderCard()).toContain('构建失败')
    expect(renderCard()).toContain('缺少上游文件')
    expect(renderCard()).not.toContain('尚未收到这一步的最新状态')
  })

  it('does not return the same dispatch for every message in the run', () => {
    useAppStore.setState({
      messages: {
        msg_plan: agentMessage('msg_plan', 'run_orch', 1),
        msg_extra: agentMessage('msg_extra', 'run_orch', 2),
      },
      dispatchesByRunId: {
        run_orch: {
          runId: 'run_orch',
          messageId: 'msg_plan',
          plan: PLAN,
          taskStatus: { task_frontend: 'pending' },
          childRunIds: {},
          reviewStatus: 'pending',
          pendingPlanId: 'pdp_1',
        },
      },
    })

    const state = useAppStore.getState()
    expect(selectDispatchForMessage(state, 'msg_plan')?.runId).toBe('run_orch')
    expect(selectDispatchForMessage(state, 'msg_extra')).toBeNull()
  })

  it('attaches a pending dispatch to the next message for that run', () => {
    useAppStore.getState().applyEvent({
      type: 'dispatch.plan.pending',
      conversationId: 'conv_1',
      timestamp: 1,
      pendingPlan: {
        id: 'pdp_1',
        conversationId: 'conv_1',
        agentId: 'ag_orchestrator',
        runId: 'run_orch',
        plan: PLAN,
        createdAt: 1,
      },
    })

    expect(useAppStore.getState().dispatchesByRunId.run_orch?.messageId).toBe('')

    useAppStore.getState().applyEvent({
      type: 'message.start',
      conversationId: 'conv_1',
      timestamp: 2,
      messageId: 'msg_plan',
      agentId: 'ag_orchestrator',
      runId: 'run_orch',
    })

    const state = useAppStore.getState()
    expect(state.dispatchesByRunId.run_orch?.messageId).toBe('msg_plan')
    expect(selectDispatchForMessage(state, 'msg_plan')?.pendingPlanId).toBe('pdp_1')
  })
})

describe('app-store run failure cleanup', () => {
  beforeEach(() => {
    resetStore()
  })

  it('adds error results for unresolved tool calls when a run fails', () => {
    useAppStore.setState({
      messages: {
        msg_tool: {
          ...agentMessage('msg_tool', 'run_failed', 1),
          status: 'streaming',
          parts: [
            {
              type: 'tool_use',
              callId: 'call_bash',
              toolName: 'bash',
              args: { command: 'npm run dev' },
            },
          ],
        },
      },
      messageIdsByConv: { conv_1: ['msg_tool'] },
    })

    useAppStore.getState().applyEvent({
      type: 'run.end',
      conversationId: 'conv_1',
      timestamp: 2,
      runId: 'run_failed',
      status: 'failed',
      error: 'process exited with code 1',
    })

    const message = useAppStore.getState().messages.msg_tool
    expect(message.status).toBe('error')
    expect(message.parts).toContainEqual({
      type: 'tool_result',
      callId: 'call_bash',
      result: '工具调用未完成：本次运行失败。process exited with code 1',
      isError: true,
    })

    useAppStore.getState().applyEvent({
      type: 'tool.result',
      conversationId: 'conv_1',
      timestamp: 3,
      messageId: 'msg_tool',
      callId: 'call_bash',
      result: 'server fallback',
      isError: true,
    })

    const results = useAppStore
      .getState()
      .messages.msg_tool.parts.filter((part) => part.type === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0]).toEqual({
      type: 'tool_result',
      callId: 'call_bash',
      result: 'server fallback',
      isError: true,
    })
  })

  it('does not duplicate existing tool results on aborted runs', () => {
    useAppStore.setState({
      messages: {
        msg_tool: {
          ...agentMessage('msg_tool', 'run_aborted', 1),
          status: 'streaming',
          parts: [
            {
              type: 'tool_use',
              callId: 'call_done',
              toolName: 'fs_read',
              args: { path: 'README.md' },
            },
            {
              type: 'tool_result',
              callId: 'call_done',
              result: 'ok',
              isError: false,
            },
          ],
        },
      },
      messageIdsByConv: { conv_1: ['msg_tool'] },
    })

    useAppStore.getState().applyEvent({
      type: 'run.end',
      conversationId: 'conv_1',
      timestamp: 2,
      runId: 'run_aborted',
      status: 'aborted',
    })

    const message = useAppStore.getState().messages.msg_tool
    expect(message.status).toBe('aborted')
    expect(message.parts.filter((part) => part.type === 'tool_result')).toHaveLength(1)
  })
})
