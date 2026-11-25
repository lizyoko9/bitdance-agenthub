import type { ChatCompletionCreateParamsStreaming } from 'openai/resources/chat/completions'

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
