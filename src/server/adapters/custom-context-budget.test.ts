import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions'
import { afterEach, expect, it, vi } from 'vitest'

import { estimateTokens } from '@/shared/model-registry'

import {
  buildArchivedBashContextResult, createCustomContextBudget, resolveCustomContextBudgetEnabled, trimCustomRunContext,
} from './custom-context-budget'

const prefix: ChatCompletionMessageParam[] = [
  { role: 'system', content: 'Preserve these instructions and skills.' },
  { role: 'user', content: 'A pinned requirement from history.' },
  { role: 'user', content: 'Current request.' },
]
const unbounded = { maxInputTokens: Infinity, toolTokens: 0 }

function exchange(label: string, ids: string[], hadError = false) {
  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'assistant',
      content: label,
      tool_calls: ids.map((id) => ({ id, type: 'function', function: { name: 'fixture', arguments: '{}' } })),
    },
    ...ids.map((id) => ({ role: 'tool' as const, tool_call_id: id, content: `${label}: ${id}` })),
  ]
  return { messages, group: { messageCount: messages.length, hadError } }
}

function projectionTokens(groups: ReturnType<typeof exchange>[]) {
  return trimCustomRunContext(
    [...prefix, ...groups.flatMap((group) => group.messages)], prefix.length,
    groups.map((group) => group.group), unbounded,
  ).estimatedInputTokens
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function archivedBashOutput(characters: number, expiresAt = Date.now() + 60_000) {
  const preview = 'a'.repeat(characters)
  const stream = { bytes: 15_000, sha256: 'a'.repeat(64), complete: true }
  return {
    status: 'completed', exitCode: 0, isError: false, timedOut: false, aborted: false, signal: null,
    output: preview, stdout: preview, stderr: '', truncated: true, stdoutTruncated: true, stderrTruncated: false,
    outputArchive: {
      status: 'complete', archiveId: 'bao_01234567-89ab-4cde-89ab-0123456789ab',
      expiresAt, streams: { stdout: stream, stderr: { ...stream, bytes: 0 } },
    },
  }
}

it('opts in only on the documented setting and gives an explicit option precedence', () => {
  vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', undefined)
  expect(resolveCustomContextBudgetEnabled()).toBe(false)
  vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', 'off')
  expect(resolveCustomContextBudgetEnabled()).toBe(false)
  expect(resolveCustomContextBudgetEnabled(true)).toBe(true)
  vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', 'on')
  expect(resolveCustomContextBudgetEnabled()).toBe(true)
  expect(resolveCustomContextBudgetEnabled(false)).toBe(false)
  vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', 'true')
  expect(() => resolveCustomContextBudgetEnabled()).toThrow('expected on or off')
  expect(resolveCustomContextBudgetEnabled(false)).toBe(false)
})

it('reserves model output and estimates the whole tool schema', () => {
  const tools: ChatCompletionTool[] = [{
    type: 'function', function: {
      name: 'fixture', description: 'A schema presented to the model.',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
    },
  }]
  const baseline = createCustomContextBudget('openai', 'gpt-4', [], 0)
  const configured = createCustomContextBudget('openai', 'gpt-4', tools, 6144)
  expect(baseline).toEqual({ maxInputTokens: 3584, toolTokens: 0 })
  expect(createCustomContextBudget('openai', 'gpt-4', [], NaN)).toEqual(baseline)
  expect(configured).toEqual({ maxInputTokens: 1536, toolTokens: estimateTokens(JSON.stringify(tools)) })
  expect(createCustomContextBudget('openai', 'gpt-4', tools, 8192).maxInputTokens).toBe(0)
  expect(trimCustomRunContext([...prefix], prefix.length, [], configured).estimatedInputTokens)
    .toBe(projectionTokens([]) + configured.toolTokens)
})

it('keeps the initial prefix and most recent error and complete exchanges by occurrence', () => {
  const oldFailure = exchange('old error', ['reused'], true)
  const newFailure = exchange('recent error', ['reused', 'other'], true)
  const oldSuccess = exchange('ordinary exchange', ['discard'])
  const latest = exchange('latest exchange', ['reused'])
  const sequence = [oldFailure, newFailure, oldSuccess, latest]
  const messages = [...prefix, ...sequence.flatMap((group) => group.messages)]
  const exchanges = sequence.map((group) => group.group)
  const maxInputTokens = projectionTokens([newFailure, latest])
  expect(trimCustomRunContext(messages, prefix.length, exchanges, { ...unbounded, maxInputTokens }))
    .toEqual({ estimatedInputTokens: maxInputTokens, omittedExchanges: 2, fits: true })
  expect(messages).toEqual([...prefix, ...newFailure.messages, ...latest.messages])
  expect(messages[prefix.length]).toBe(newFailure.messages[0])
  expect(exchanges).toEqual([newFailure.group, latest.group])
})

it('stops omitting once the oldest eligible exchange has freed enough space', () => {
  const first = exchange('first', ['same'])
  const second = exchange('second', ['same'])
  const latest = exchange('latest error', ['same', 'other'], true)
  const groups = [first, second, latest]
  const messages = [...prefix, ...groups.flatMap((group) => group.messages)]
  const exchanges = groups.map((group) => group.group)
  const maxInputTokens = projectionTokens([second, latest])
  expect(trimCustomRunContext(messages, prefix.length, exchanges, { ...unbounded, maxInputTokens }).omittedExchanges).toBe(1)
  expect(messages).toEqual([...prefix, ...second.messages, ...latest.messages])
  expect(exchanges).toEqual([second.group, latest.group])
})

it('leaves both inputs untouched if the protected context cannot fit', () => {
  const removable = exchange('old exchange', ['old'])
  const latestError = exchange('latest error', ['error'], true)
  const latest = exchange('latest exchange', ['latest'])
  const original = [...prefix, ...removable.messages, ...latestError.messages, ...latest.messages]
  const originalExchanges = [removable.group, latestError.group, latest.group]
  const messages = [...original]
  const exchanges = [...originalExchanges]
  const protectedTokens = projectionTokens([latestError, latest])
  expect(trimCustomRunContext(messages, prefix.length, exchanges, { ...unbounded, maxInputTokens: protectedTokens - 1 }))
    .toEqual({ estimatedInputTokens: protectedTokens, omittedExchanges: 0, fits: false })
  expect(messages).toEqual(original)
  expect(exchanges).toEqual(originalExchanges)
  expect(trimCustomRunContext([...prefix], prefix.length, [], { ...unbounded, maxInputTokens: 0 }).fits).toBe(false)
})

it('drops older exchanges first and compacts only the largest needed archive-backed success in a retained failure batch', () => {
  const old = exchange('replaceable exchange', ['same'])
  const failureBatch = exchange('failure batch', ['same', 'smaller', 'error'], true)
  const latest = exchange('latest exchange', ['same'])
  const bigger = archivedBashOutput(8_000)
  const smaller = archivedBashOutput(3_000)
  const errorContent = JSON.stringify({ exitCode: 23, stderr: 'Scan field ticket in the saved log.' })
  failureBatch.messages[1] = { role: 'tool', tool_call_id: 'same', content: JSON.stringify(bigger) }
  failureBatch.messages[2] = { role: 'tool', tool_call_id: 'smaller', content: JSON.stringify(smaller) }
  failureBatch.messages[3] = { role: 'tool', tool_call_id: 'error', content: errorContent }
  const compactBiggest = buildArchivedBashContextResult(bigger, 1)!
  const compactSmaller = buildArchivedBashContextResult(smaller, 2)!
  const exchangeMeta = [
    old.group,
    { ...failureBatch.group, archiveResults: [compactSmaller, compactBiggest] },
    latest.group,
  ]
  const messages = [...prefix, ...old.messages, ...failureBatch.messages, ...latest.messages]
  const expected = [...prefix, failureBatch.messages[0], {
    role: 'tool' as const, tool_call_id: 'same', content: compactBiggest.content,
  }, ...failureBatch.messages.slice(2), ...latest.messages]
  const maxInputTokens = trimCustomRunContext(expected, expected.length, [], unbounded).estimatedInputTokens

  expect(trimCustomRunContext(messages, prefix.length, exchangeMeta, { ...unbounded, maxInputTokens }))
    .toEqual({ estimatedInputTokens: maxInputTokens, omittedExchanges: 1, fits: true })
  expect(messages).toEqual(expected)
  expect(exchangeMeta).toHaveLength(2)
  expect(JSON.parse(compactBiggest.content)).toMatchObject({
    contextCompacted: true, exitCode: 0, status: 'completed', isError: false, outputArchive: bigger.outputArchive,
  })
  expect(JSON.parse(compactBiggest.content)).not.toHaveProperty('stdout')
})

it('keeps raw results intact when archive compaction is insufficient or the receipt has expired', () => {
  const output = archivedBashOutput(8_000)
  const candidate = buildArchivedBashContextResult(output, 1)!
  const group = exchange('only exchange', ['large-log'])
  const raw = { role: 'tool' as const, tool_call_id: 'large-log', content: JSON.stringify(output) }
  const messages = [...prefix, group.messages[0], raw]
  const exchanges = [{ ...group.group, archiveResults: [candidate] }]
  const compacted = [...prefix, group.messages[0], { ...raw, content: candidate.content }]
  const compactedTokens = trimCustomRunContext(compacted, compacted.length, [], unbounded).estimatedInputTokens

  expect(trimCustomRunContext(messages, prefix.length, exchanges,
    { ...unbounded, maxInputTokens: compactedTokens - 1 }).fits).toBe(false)
  expect(messages.at(-1)).toBe(raw)
  expect(exchanges[0].archiveResults[0]).toBe(candidate)

  vi.spyOn(Date, 'now').mockReturnValue(output.outputArchive.expiresAt)
  expect(trimCustomRunContext(messages, prefix.length, exchanges,
    { ...unbounded, maxInputTokens: compactedTokens }).fits).toBe(false)
  expect(messages.at(-1)).toBe(raw)
})

it('creates no compact view for a failure, a complete inline preview, or an incomplete archive', () => {
  const value = archivedBashOutput(8_000)
  expect(buildArchivedBashContextResult({ ...value, exitCode: 23, isError: true }, 1)).toBeUndefined()
  expect(buildArchivedBashContextResult({ ...value, truncated: false }, 1)).toBeUndefined()
  expect(buildArchivedBashContextResult({ ...value, outputArchive: undefined }, 1)).toBeUndefined()
  expect(buildArchivedBashContextResult({
    ...value, outputArchive: { ...value.outputArchive, status: 'partial' },
  }, 1)).toBeUndefined()
})

it('charges each visible image independently of URL length while counting reasoning and arguments', () => {
  const text = { type: 'text' as const, text: 'Describe the images.' }
  const image = (url: string) => ({ type: 'image_url' as const, image_url: { url, detail: 'high' as const } })
  const estimate = (messages: ChatCompletionMessageParam[]) =>
    trimCustomRunContext(messages, messages.length, [], unbounded).estimatedInputTokens
  const short = image('https://example.invalid/image.png')
  const long = image('data:image/png;base64,' + 'x'.repeat(300_000))
  const withImages: ChatCompletionMessageParam[] = [{ role: 'user', content: [text, short, long] }]
  expect(estimate(withImages)).toBe(estimate([{ role: 'user', content: [text, short, short] }]))
  expect(estimate(withImages) - estimate([{ role: 'user', content: [text] }])).toBeGreaterThanOrEqual(8192)
  expect(withImages[0]).toEqual({ role: 'user', content: [text, short, long] })
  const assistant = exchange('answer', ['call']).messages[0]
  const extended = { ...assistant, reasoning_content: 'x'.repeat(4000) }
  expect(estimate([extended]) - estimate([assistant])).toBeGreaterThanOrEqual(1000)
  if (assistant.role !== 'assistant') throw new Error('Expected the fixture to start with an assistant message')
  const tool_calls = [{
    type: 'function' as const, id: 'call', function: { name: 'fixture', arguments: 'x'.repeat(4000) },
  }]
  expect(estimate([{ ...assistant, tool_calls }]) - estimate([assistant])).toBeGreaterThanOrEqual(999)
})
