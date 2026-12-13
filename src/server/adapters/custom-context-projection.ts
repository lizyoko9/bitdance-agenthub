import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions'

// Only the model projection may omit a redundant merged view. Events and archives share the original value.
export function projectCustomToolResult(toolName: string, value: unknown, isError: boolean | undefined): unknown {
  if (toolName !== 'bash' || isError !== false || !value || typeof value !== 'object' || Array.isArray(value)) return value
  const { output, ...fields } = value as Record<string, unknown>
  if (
    fields.status !== 'completed' || fields.isError !== false || fields.exitCode !== 0 || fields.failure !== undefined ||
    fields.signal !== null || fields.timedOut !== false || fields.aborted !== false ||
    fields.truncated !== false || fields.stdoutTruncated !== false || fields.stderrTruncated !== false ||
    typeof output !== 'string' || output.length === 0
  ) return value
  const { stdout, stderr } = fields
  return (stdout === output && stderr === '') || (stderr === output && stdout === '') ? fields : value
}

export interface CustomProjectionHistorySource {
  kind: 'message' | 'summary'
  id: string
  messageCount: number
}

export interface PreparedCustomProjection {
  turn: number
  state: 'prepared' | 'context_budget_rejected'
  parameters: ChatCompletionCreateParamsStreaming
  exchanges: {
    messageId: string
    calls: { id: string; compacted: boolean }[]
  }[]
  omittedExchangeMessageIds: string[]
}
