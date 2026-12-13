import type {
  ChatCompletionMessageParam, ChatCompletionTool, ChatCompletionToolMessageParam,
} from 'openai/resources/chat/completions'
import { z } from 'zod'

import { estimateTokens, getModelLimits } from '@/shared/model-registry'
import type { ModelProvider } from '@/shared/types'

const INPUT_MARGIN = 512
const IMAGE_TOKENS = 4096

const completePipeSchema = z.object({
  bytes: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  complete: z.literal(true),
})
const recoverableBashSchema = z.object({
  exitCode: z.literal(0),
  status: z.literal('completed'),
  isError: z.literal(false),
  timedOut: z.literal(false),
  aborted: z.literal(false),
  signal: z.null(),
  truncated: z.literal(true),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  outputArchive: z.object({
    status: z.literal('complete'),
    archiveId: z.string().startsWith('bao_').length(40),
    expiresAt: z.number().int().positive(),
    streams: z.object({ stdout: completePipeSchema, stderr: completePipeSchema }),
    reasons: z.array(z.string()).optional(),
  }),
})

export interface CustomContextArchiveResult {
  messageOffset: number
  expiresAt: number
  content: string
}

export interface CustomContextExchange {
  messageId?: string
  messageCount: number
  hadError: boolean
  archiveResults?: CustomContextArchiveResult[]
}

export function buildArchivedBashContextResult(
  value: unknown,
  messageOffset: number,
): CustomContextArchiveResult | undefined {
  if (!value || typeof value !== 'object' || !('outputArchive' in value)) return
  const result = recoverableBashSchema.safeParse(value)
  if (!result.success || result.data.outputArchive.expiresAt <= Date.now()) return
  return {
    messageOffset,
    expiresAt: result.data.outputArchive.expiresAt,
    content: JSON.stringify({
      ...result.data,
      contextCompacted: true,
      contextNote: 'Inline Bash preview was omitted to fit the context budget. Use read_bash_output with this archiveId to retrieve stdout or stderr.',
    }),
  }
}

export interface CustomContextBudget {
  readonly maxInputTokens: number
  readonly toolTokens: number
}

export function resolveCustomContextBudgetEnabled(override?: boolean): boolean {
  if (override !== undefined) return override
  const value = process.env.AGENTHUB_CUSTOM_CONTEXT_BUDGET
  if (value === undefined || value === 'off') return false
  if (value === 'on') return true
  throw new Error('Invalid AGENTHUB_CUSTOM_CONTEXT_BUDGET: expected on or off')
}

export function createCustomContextBudget(
  provider: ModelProvider,
  modelId: string,
  tools: readonly ChatCompletionTool[],
  maxCompletionTokens?: number,
): CustomContextBudget {
  const limits = getModelLimits(provider, modelId)
  const requestedReserve = maxCompletionTokens !== undefined && Number.isFinite(maxCompletionTokens) && maxCompletionTokens > 0
    ? maxCompletionTokens : 0
  const outputReserve = Math.max(limits.outputReserve, requestedReserve)
  return {
    maxInputTokens: Math.max(0, limits.contextWindow - outputReserve - INPUT_MARGIN),
    toolTokens: tools.length === 0 ? 0 : estimateTokens(JSON.stringify(tools)),
  }
}

export function estimateMessageTokens(message: ChatCompletionMessageParam): number {
  if (message.role !== 'user' || !Array.isArray(message.content)) {
    return estimateTokens(`${JSON.stringify(message)},`)
  }
  let imageTokens = 0
  const content = message.content.map((part) => {
    if (part.type !== 'image_url') return part
    imageTokens += IMAGE_TOKENS
    return { type: part.type, image_url: { detail: part.image_url.detail } }
  })
  return estimateTokens(`${JSON.stringify({ ...message, content })},`) + imageTokens
}

export function trimCustomRunContext(
  messages: ChatCompletionMessageParam[],
  fixedMessageCount: number,
  exchanges: CustomContextExchange[],
  budget: CustomContextBudget,
): { estimatedInputTokens: number; omittedExchanges: number; fits: boolean } {
  if (!Number.isInteger(fixedMessageCount) || fixedMessageCount < 0 || fixedMessageCount > messages.length) {
    throw new Error('Invalid protected Custom context prefix length')
  }
  const tokenCounts = messages.map(estimateMessageTokens)
  let estimatedInputTokens = budget.toolTokens + tokenCounts.reduce((total, count) => total + count, 0)
  let latestFailureIndex = -1
  let offset = fixedMessageCount
  const exchangeStarts: number[] = []
  const exchangeTokens = exchanges.map((exchange, index) => {
    exchangeStarts.push(offset)
    const end = offset + exchange.messageCount
    if (!Number.isInteger(exchange.messageCount) || exchange.messageCount < 2 || end > messages.length) {
      throw new Error('Invalid Custom context tool exchange length')
    }
    let tokens = 0
    for (; offset < end; offset++) tokens += tokenCounts[offset]
    if (exchange.hadError) latestFailureIndex = index
    return tokens
  })
  if (offset !== messages.length) throw new Error('Custom context exchanges do not cover every non-prefix message')

  const omitted = new Set<number>()
  for (let index = 0; estimatedInputTokens > budget.maxInputTokens && index < exchanges.length - 1; index++) {
    if (index === latestFailureIndex) continue
    estimatedInputTokens -= exchangeTokens[index]
    omitted.add(index)
  }

  const replacements = new Map<number, ChatCompletionToolMessageParam>()
  if (estimatedInputTokens > budget.maxInputTokens) {
    const now = Date.now()
    const candidates: { index: number; message: ChatCompletionToolMessageParam; savings: number }[] = []
    for (const [index, exchange] of exchanges.entries()) {
      if (omitted.has(index)) continue
      for (const archive of exchange.archiveResults ?? []) {
        if (archive.expiresAt <= now || archive.messageOffset < 1 || archive.messageOffset >= exchange.messageCount) continue
        const messageIndex = exchangeStarts[index] + archive.messageOffset
        const original = messages[messageIndex]
        if (original?.role !== 'tool') continue
        const message = { ...original, content: archive.content }
        const savings = tokenCounts[messageIndex] - estimateMessageTokens(message)
        if (savings > 0) candidates.push({ index: messageIndex, message, savings })
      }
    }
    candidates.sort((first, second) => second.savings - first.savings)
    for (const candidate of candidates) {
      if (estimatedInputTokens <= budget.maxInputTokens) break
      estimatedInputTokens -= candidate.savings
      replacements.set(candidate.index, candidate.message)
    }
  }

  if (estimatedInputTokens > budget.maxInputTokens) {
    return { estimatedInputTokens, omittedExchanges: 0, fits: false }
  }
  for (const [index, message] of replacements) messages[index] = message
  if (omitted.size > 0) {
    let messageReadIndex = fixedMessageCount
    let messageWriteIndex = fixedMessageCount
    let exchangeWriteIndex = 0
    for (const [index, exchange] of exchanges.entries()) {
      const end = messageReadIndex + exchange.messageCount
      if (omitted.has(index)) {
        messageReadIndex = end
        continue
      }
      exchanges[exchangeWriteIndex++] = exchange
      for (; messageReadIndex < end; messageReadIndex++) {
        messages[messageWriteIndex++] = messages[messageReadIndex]
      }
    }
    messages.length = messageWriteIndex
    exchanges.length = exchangeWriteIndex
  }
  return { estimatedInputTokens, omittedExchanges: omitted.size, fits: true }
}
