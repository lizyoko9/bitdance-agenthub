import { describe, expect, it } from 'vitest'

import type { MessagePart, MessageRecord } from '@/shared/types'

import { projectExecutions, setExecutionOpen } from './execution-fold'

const thought: MessagePart = { type: 'thinking', content: '核对配置' }
const text: MessagePart = { type: 'text', content: '检查完成' }
const call: MessagePart = { type: 'tool_use', toolName: 'bash', args: { command: 'pwd' }, callId: 'same' }
const result: MessagePart = { type: 'tool_result', callId: 'same', result: 'ok', isError: false }

function agent(id: string, parts: MessagePart[] = [call, result], overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id, role: 'agent', conversationId: 'conv', agentId: 'a', runId: 'run', parts, status: 'complete',
    parentMessageId: null, mentionedAgentIds: [], usage: null, createdAt: 0, ...overrides,
  }
}

const view = (messages: MessageRecord[], opened = new Set<string>(), jump?: string) =>
  projectExecutions(messages, new Set(), opened, jump)

describe('execution history projection', () => {
  it('keeps a single tool intact and scopes repeated call IDs to the original message', () => {
    const a = agent('a')
    expect(view([a]).byMessage.size).toBe(0)
    const b = agent('b', [thought, call, { ...result, isError: true }])
    const c = agent('c', [thought, text])
    const projection = view([a, b, c])
    expect(projection.rows).toEqual([a, c])
    expect(projection.byMessage.get('a')?.get(0)).toMatchObject({ total: 2, failed: 1, expanded: false })
    expect(projection.hiddenBy.get('b')).toBe('a')
    expect(projection.byMessage.get('c')?.get(0)).toBeNull()
    expect(projection.byMessage.get('c')?.has(1)).toBe(false)
    expect(b.parts).toEqual([thought, call, { ...result, isError: true }])
  })

  it('preserves visible replies, artifacts and an unmatched rejection between operations', () => {
    const a = agent('a', [thought, call, result, text, call, result])
    const b = agent('b', [thought, { ...result, callId: 'denied', isError: true }])
    const c = agent('c', [call, result, { type: 'artifact_ref', artifactId: 'output' }, thought])
    const projection = view([a, b, c])
    expect(projection.rows).toEqual([a, b, c])
    expect(projection.byMessage.get('a')?.get(0)?.total).toBe(1)
    expect(projection.byMessage.get('a')?.has(3)).toBe(false)
    expect(projection.byMessage.get('a')?.get(4)?.total).toBe(1)
    expect(projection.byMessage.get('c')?.has(0)).toBe(false)
    expect(projection.byMessage.get('c')?.get(3)?.total).toBe(0)
  })

  it('does not cross approval, question or plan boundaries', () => {
    const a = agent('a')
    const b = agent('b', [call, result, { ...call, toolName: 'mcp__agenthub__ask_user' }, thought])
    const c = agent('c', [{ ...call, toolName: 'plan_tasks' }, result])
    const projection = view([a, b, c])
    expect(projection.rows).toEqual([a, b, c])
    expect(projection.byMessage.get('b')?.has(2)).toBe(false)
    expect(projection.byMessage.has('c')).toBe(false)
    expect(projectExecutions([a, b], new Set(['b']), new Set()).byMessage.has('a')).toBe(false)
  })

  it.each<Partial<MessageRecord>>([
    { role: 'user' }, { role: 'system' }, { runId: null }, { runId: 'next' }, { agentId: 'other' },
    { conversationId: 'other' }, { parentMessageId: 'p' }, { mentionedAgentIds: ['a'] },
    { status: 'error' }, { status: 'aborted' },
  ])('preserves boundaries around %o', override => {
    const messages = [agent('a'), agent('b', [call, result], override), agent('c')]
    expect(view(messages).byMessage.size).toBe(0)
  })

  it('keeps a streaming thought open when the first tool arrives and hides the next empty shell', () => {
    const a = agent('a', [thought], { status: 'streaming' })
    const first = view([a]).byMessage.get('a')!.get(0)!
    expect(first).toMatchObject({ total: 0, thinking: true, expanded: false })
    const open = setExecutionOpen(new Set(), [first], true)
    const b = agent('b', [], { status: 'streaming' })
    const projection = view([agent('a', [thought, call, result]), b], open)
    expect(projection.byMessage.get('a')?.get(0)).toMatchObject({ total: 1, waiting: true, expanded: true })
    expect(projection.rows).toHaveLength(1)
    const next = view([agent('a', [thought, call, result]), { ...b, parts: [thought, text] }], open)
    expect(next.rows).toHaveLength(2)
    expect(next.byMessage.get('a')?.get(0)?.thinking).toBe(false)
  })

  it('distinguishes active tools, thinking and missing results without dropping previous failures', () => {
    const a = agent('a', [call, { ...result, isError: true }])
    const b = agent('b', [thought, call], { status: 'streaming' })
    const header = (message: MessageRecord) => view([a, message]).byMessage.get('a')?.get(0)
    expect(header({ ...b, parts: [thought] })).toMatchObject({ thinking: true, total: 1, failed: 1 })
    expect(header(b)).toMatchObject({ current: 'bash', total: 2, failed: 1, missing: 0 })
    expect(header({ ...b, status: 'complete' })).toMatchObject({ failed: 1, missing: 1 })
    expect(header({ ...b, parts: [thought, call, result] })).toMatchObject({ failed: 1, missing: 0 })
  })

  it('opens jump targets before virtualization and keeps expanded groups open as pages and calls arrive', () => {
    const steps = Array.from({ length: 100 }, (_, i) => agent(String(i)))
    const jump = view(steps.slice(1, 95), new Set(), '84')
    expect(jump.rows[83].id).toBe('84')
    const open = setExecutionOpen(new Set(), jump.openedByJump, true)
    const updated = view(steps, open)
    expect(updated.rows).toHaveLength(100)
    const group = updated.byMessage.get('0')!.get(0)!
    expect(group).toMatchObject({ expanded: true, total: 100 })
    const closed = setExecutionOpen(open, [group], false)
    expect(view(steps, closed).rows).toEqual([steps[0]])
  })
})
