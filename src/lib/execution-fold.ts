import type { MessagePart, MessageRecord } from '@/shared/types'

type Position = { messageId: string; index: number }
export type ExecutionGroup = {
  members: Position[]
  expanded: boolean
  total: number
  failed: number
  missing: number
  current?: string
  thinking: boolean
  waiting?: boolean
}

// A group marks the toggle position. null hides just this part, absent entries render normally.
export type ExecutionParts = ReadonlyMap<number, ExecutionGroup | null>
export type ToggleExecution = (group: ExecutionGroup) => void

function key({ messageId, index }: Position) {
  return messageId + ':' + index
}

export function setExecutionOpen(previous: ReadonlySet<string>, groups: ExecutionGroup[], open: boolean) {
  const next = new Set(previous)
  // Track members so that prepending a history page can move the start of an open group.
  for (const group of groups) {
    for (const member of group.members) {
      if (open) next.add(key(member))
      else next.delete(key(member))
    }
  }
  return next
}

export function indexTools(parts: MessagePart[]) {
  const results = new Map<string, Extract<MessagePart, { type: 'tool_result' }>>()
  const calls = new Set<string>()
  for (const part of parts) {
    if (part.type === 'tool_use') calls.add(part.callId)
    if (part.type === 'tool_result') results.set(part.callId, part)
  }
  return { calls, results }
}

export function projectExecutions(
  messages: readonly MessageRecord[],
  planIds: ReadonlySet<string>,
  expanded: ReadonlySet<string>,
  jumpId?: string,
) {
  const byMessage = new Map<string, Map<number, ExecutionGroup | null>>()
  const hiddenBy = new Map<string, string>()
  const withContent = new Set<string>()
  const openedByJump: ExecutionGroup[] = []
  let group: ExecutionGroup | undefined
  let previous: MessageRecord | undefined

  function finish() {
    const block = group
    group = undefined
    // Single commands keep their original copyable terminal. A first thinking
    // part starts the same disclosure that later tool calls will extend.
    if (!block || (block.total === 1 && block.members.length === 1)) return
    block.expanded = block.members.some(member => expanded.has(key(member)))
    if (!block.expanded && jumpId && block.members.some(member => member.messageId === jumpId)) {
      block.expanded = true
      openedByJump.push(block)
    }
    const first = block.members[0]
    for (const member of block.members) {
      if (member !== first && block.expanded) continue
      const parts = byMessage.get(member.messageId) ?? new Map<number, ExecutionGroup | null>()
      parts.set(member.index, member === first ? block : null)
      byMessage.set(member.messageId, parts)
      if (member.messageId !== first.messageId) hiddenBy.set(member.messageId, first.messageId)
    }
  }

  for (const message of messages) {
    if (message.role !== 'agent') {
      finish()
      previous = undefined
      continue
    }
    const isolated = !message.agentId || !message.runId || message.parentMessageId ||
      message.mentionedAgentIds.length > 0 || planIds.has(message.id) ||
      message.status === 'error' || message.status === 'aborted'
    if (isolated || previous?.conversationId !== message.conversationId ||
        previous.agentId !== message.agentId || previous.runId !== message.runId) finish()
    // Custom starts a fresh message before the first token of every turn.
    if (group && message.parts.length === 0 && message.status === 'streaming' &&
        group.members.length > 1 && message.id !== jumpId) {
      group.waiting = true
      hiddenBy.set(message.id, group.members[0].messageId)
    }
    const { calls, results } = indexTools(message.parts)
    for (const [index, part] of message.parts.entries()) {
      if (part.type === 'tool_result' && (calls.has(part.callId) || !part.isError)) continue
      if (part.type === 'text' && !part.content.trim()) continue
      if ((part.type !== 'thinking' && part.type !== 'tool_use') ||
          (part.type === 'tool_use' && /(?:^|[._])(plan_tasks|ask_user|askuserquestion)$/i.test(part.toolName))) {
        withContent.add(message.id)
        finish()
        continue
      }
      group ??= { members: [], total: 0, failed: 0, missing: 0, expanded: false, thinking: false }
      group.members.push({ messageId: message.id, index })
      group.thinking = part.type === 'thinking' && message.status === 'streaming' && index === message.parts.length - 1
      if (part.type === 'tool_use') {
        group.total++
        const completion = results.get(part.callId)
        if (completion?.isError) group.failed++
        if (!completion) {
          if (message.status === 'streaming') group.current = part.toolName
          else group.missing++
        }
      }
    }
    if (isolated || message.parts.length === 0) finish()
    previous = message
  }
  finish()

  // Only remove rows entirely covered by a preceding toggle. A mixed row may end
  // one group, contain an answer or an approval, and start another group.
  const rows = messages.filter(message => {
    if (!hiddenBy.has(message.id)) return true
    const folded = byMessage.get(message.id)
    const visible = withContent.has(message.id) || message.parts.some((part, i) =>
      (part.type === 'tool_use' || part.type === 'thinking') && folded?.get(i) !== null)
    if (visible) hiddenBy.delete(message.id)
    return visible
  })
  return { rows, byMessage, hiddenBy, openedByJump }
}
