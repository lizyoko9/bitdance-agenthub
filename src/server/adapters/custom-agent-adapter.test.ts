import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createEvalRequestPolicy, createEvalToolPolicy, EvalBudgetExceededError } from '../../../eval/terminalbench/request-policy'
import type { StreamEvent } from '@/shared/types'

import { CustomAgentAdapter } from './custom-agent-adapter'
import { DEFAULT_CUSTOM_MAX_TURNS, CustomAgentTerminationError, MAX_CUSTOM_REQUEST_TIMEOUT_MS } from './custom-agent-limits'
import { createCustomContextBudget, estimateMessageTokens } from './custom-context-budget'
import type { CustomRequestObservation } from './custom-request-policy'
import type { AdapterInput } from './types'

const tools = vi.hoisted(() => ({ execute: vi.fn() }))
const sdk = vi.hoisted(() => ({ clients: [] as { provided: boolean; timeout?: number; effectiveTimeout: number }[] }))
vi.mock('openai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('openai')>()
  return {
    ...actual,
    default: class extends actual.default {
      constructor(options: ConstructorParameters<typeof actual.default>[0]) {
        super(options)
        sdk.clients.push({ provided: Object.hasOwn(options ?? {}, 'timeout'), timeout: options?.timeout, effectiveTimeout: this.timeout })
      }
    },
  }
})
vi.mock('@/server/tools/registry', () => ({
  toolRegistry: {
    resolve: (names: string[]) => names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
    execute: tools.execute,
  },
}))

const input = (patch: Partial<AdapterInput> = {}): AdapterInput => ({
  agentId: 'agent-request-test', conversationId: 'conv-request-test', runId: 'run-request-test',
  workspacePath: '/app', prompt: 'Complete the task', systemPrompt: 'Use the available tools',
  apiKey: 'not-a-real-key', apiBaseUrl: null, modelId: 'gpt-6-luna', toolNames: [],
  customConfig: { modelProvider: 'openai' }, ...patch,
})

function response(chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-public-test' },
  })
}

function chunk(choices: unknown[], usage?: unknown) {
  return { id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1, model: 'gpt-6-luna-test', system_fingerprint: 'fp-test', choices, ...(usage ? { usage } : {}) }
}

const done = () => response([chunk([{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }])])

const toolResponse = (finishReason: string | null = 'tool_calls', name = 'bash') => response([
  chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-tool', type: 'function', function: { name, arguments: '{"command":"pwd"}' } }] }, finish_reason: finishReason }]),
  chunk([], { prompt_tokens: 10, completion_tokens: 2 }),
])

function exchangeResponse(calls: { id: string; command: string }[], reasoning: string) {
  return response([
    chunk([{ index: 0, delta: { reasoning_content: reasoning, tool_calls: calls.map((call, index) => ({
      index, id: call.id, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: call.command }) },
    })) }, finish_reason: 'tool_calls' }]),
    chunk([], { prompt_tokens: 10, completion_tokens: 2 }),
  ])
}

interface RequestMessage {
  role: string
  content?: string
  tool_calls?: { id: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
  reasoning_content?: string
}

async function consume(adapter: CustomAgentAdapter, adapterInput = input(), signal = new AbortController().signal) {
  const events: StreamEvent[] = []
  for await (const event of adapter.stream(adapterInput, signal)) events.push(event)
  return events
}

describe('Custom adapter optional request policy', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.clearAllMocks()
    sdk.clients.length = 0
    vi.stubEnv('AGENTHUB_CUSTOM_MAX_TURNS', undefined)
    vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', undefined)
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(async () => done())
    tools.execute.mockResolvedValue({ ok: true, value: { exitCode: 0 } })
  })

  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  it('can complete beyond eight turns with the finite default', async () => {
    let turn = 0
    fetchMock.mockImplementation(async () => ++turn <= 9 ? toolResponse() : done())
    const events = await consume(new CustomAgentAdapter(), input({ toolNames: ['bash'] }))
    expect(fetchMock).toHaveBeenCalledTimes(10)
    expect(tools.execute).toHaveBeenCalledTimes(9)
    expect(events.at(-1)?.type).toBe('run.usage')
  })

  describe('dispatch turn budget', () => {
    const child = () => input({ authorizeDispatch: () => true, toolNames: ['bash', 'report_task_result'] })
    const notes = (index: number) => {
      const body = JSON.parse(String(fetchMock.mock.calls[index][1]?.body)) as { messages: RequestMessage[] }
      return body.messages.filter(m => m.role === 'user' && m.content?.startsWith('<dispatch_budget>'))
        .map(m => m.content)
    }

    it('leaves time for the report and explicit stop without accumulating reminders', async () => {
      const adapter = new CustomAgentAdapter()
      let turn = 0
      fetchMock.mockImplementation(async () => {
        turn++
        if (turn === 32) return done()
        if (turn === 31 && notes(30)[0]?.includes('report_task_result')) return toolResponse('tool_calls', 'report_task_result')
        return toolResponse()
      })
      tools.execute.mockImplementation(async name => ({ ok: true, value: name === 'report_task_result'
        ? { status: 'complete', summary: 'Verified.' } : { exitCode: 0 } }))
      const events = await consume(adapter, child())
      expect(fetchMock).toHaveBeenCalledTimes(32)
      expect(notes(10)).toEqual([])
      expect(notes(28)).toEqual([expect.stringContaining('4 responses left')])
      expect(notes(30)).toEqual([expect.stringContaining('2 responses left')])
      expect(notes(31)).toEqual([expect.stringContaining('Report received')])
      expect(events.filter(event => event.type === 'tool.call' && event.toolName === 'report_task_result')).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: { inputTokens: 310 } })
    })

    it('uses the effective cap, retries a rejected report, and never converts a final tool into success', async () => {
      vi.stubEnv('AGENTHUB_CUSTOM_MAX_TURNS', '8')
      const adapter = new CustomAgentAdapter({ maxTurns: 3 })
      fetchMock.mockImplementation(async () => toolResponse('tool_calls', 'report_task_result'))
      tools.execute.mockResolvedValueOnce({ ok: false, error: 'Invalid task result report' })
        .mockResolvedValueOnce({ ok: true, value: { status: 'blocked', summary: 'Need input.' } })
      await expect(consume(adapter, child())).rejects.toMatchObject({ code: 'iteration_limit', turns: 3 })
      expect(notes(1)).toEqual([expect.stringContaining('2 responses left')])
      expect(notes(1)[0]).not.toContain('Report received')
      expect(notes(2)).toEqual([expect.stringContaining('Report received')])
      expect(fetchMock).toHaveBeenCalledTimes(3)
      fetchMock.mockImplementation(async () => done())
      await consume(adapter, child())
      expect(notes(3)[0]).not.toContain('Report received')
    })

    it('keeps the last-turn failure honest when no report was submitted', async () => {
      fetchMock.mockImplementation(async () => toolResponse())
      await expect(consume(new CustomAgentAdapter({ maxTurns: 2 }), child()))
        .rejects.toMatchObject({ code: 'iteration_limit', turns: 2 })
      expect(notes(1)).toEqual([expect.stringContaining('No report received')])
      expect(tools.execute).toHaveBeenCalledTimes(2)
    })

    it('omits notes for ordinary runs, evaluation, and insufficient context', async () => {
      for (const [options, patch] of [
        [{}, { authorizeDispatch: undefined }],
        [createEvalRequestPolicy(), {}],
        [{ toolPolicy: createEvalToolPolicy(2) }, {}],
        [{}, { modelId: 'gpt-4', prompt: 'a'.repeat(18000) }],
      ] as const) {
        fetchMock.mockClear().mockResolvedValueOnce(toolResponse()).mockResolvedValueOnce(done())
        await consume(new CustomAgentAdapter({ ...options, maxTurns: 2 }), { ...child(), ...patch })
        expect(notes(0)).toEqual([])
        expect(notes(1)).toEqual([])
      }
    })
  })

  it('denies an unadvertised Bash call before publishing or executing it in an ordinary run', async () => {
    fetchMock.mockResolvedValueOnce(toolResponse())
    const beforeTool = vi.fn()
    const events = await consume(new CustomAgentAdapter({ toolPolicy: { beforeTool } }), input({ toolNames: [] }))
    expect(beforeTool).toHaveBeenCalledTimes(1)
    expect(beforeTool).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'bash' }), expect.any(AbortSignal))
    expect(tools.execute).not.toHaveBeenCalled()
    expect(events.some(event => event.type === 'tool.call')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool.result', isError: true, result: expect.objectContaining({ kind: 'policy_denied', toolName: 'bash' }),
    }))
  })

  it.each(['deploy_workspace', 'deploy_artifact'])('refuses a hidden %s call from an offline dispatch', async name => {
    fetchMock.mockResolvedValueOnce(toolResponse('tool_calls', name))
    const executeIsolatedTool = vi.fn()
    const events = await consume(new CustomAgentAdapter(), input({
      toolNames: ['bash', 'report_task_result'], isolatedDispatch: true, executeIsolatedTool,
    }))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool.result', isError: true, result: expect.objectContaining({ kind: 'policy_denied', toolName: name }),
    }))
    expect(events.some(e => e.type === 'tool.call' || e.type === 'deploy.status')).toBe(false)
    expect(executeIsolatedTool).not.toHaveBeenCalled()
    expect(tools.execute).not.toHaveBeenCalled()
  })

  it('rechecks host authorization when execution resumes after publishing a tool call', async () => {
    fetchMock.mockResolvedValueOnce(toolResponse())
    let authorized = true
    const args = input({ toolNames: ['bash'], authorizeDispatch: () => authorized })
    const run = async () => {
      for await (const event of new CustomAgentAdapter().stream(args, new AbortController().signal)) {
        if (event.type === 'tool.call') authorized = false
      }
    }
    await expect(run()).rejects.toThrow('Dispatch workspace or permissions changed')
    expect(tools.execute).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects the seventh tool before publishing or executing it and retains usage', async () => {
    fetchMock.mockImplementation(async () => toolResponse())
    const events: StreamEvent[] = []
    const adapter = new CustomAgentAdapter({ ...createEvalRequestPolicy(), toolPolicy: createEvalToolPolicy(6) })
    const run = async () => {
      for await (const event of adapter.stream(input({ toolNames: ['bash'] }), new AbortController().signal)) events.push(event)
    }
    await expect(run()).rejects.toMatchObject({ code: 'budget_exhausted', message: 'budget_exhausted: maximum tool calls reached' })
    expect(tools.execute).toHaveBeenCalledTimes(6)
    expect(events.filter((event) => event.type === 'tool.call')).toHaveLength(6)
    expect(fetchMock).toHaveBeenCalledTimes(7)
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: { inputTokens: 70, outputTokens: 14 } })
    expect(events.at(-2)?.type).toBe('message.end')
  })

  it('shares the opt-in tool allowance across runs on the same adapter', async () => {
    fetchMock.mockImplementation(async () => toolResponse())
    const adapter = new CustomAgentAdapter({ maxTurns: 1, toolPolicy: createEvalToolPolicy(6) })
    const outcomes = await Promise.allSettled(Array.from({ length: 7 }, (_, n) =>
      consume(adapter, input({ runId: `shared-${n}`, toolNames: ['bash'] }))))
    expect(tools.execute).toHaveBeenCalledTimes(6)
    expect(outcomes.filter((outcome) => outcome.status === 'rejected' && outcome.reason.code === 'iteration_limit')).toHaveLength(6)
    expect(outcomes.filter((outcome) => outcome.status === 'rejected' && outcome.reason.code === 'budget_exhausted')).toHaveLength(1)
  })

  it('retains native nonzero exit values and false error flags with the tool policy enabled', async () => {
    fetchMock.mockResolvedValueOnce(toolResponse())
    tools.execute.mockResolvedValueOnce({ ok: true, value: { exitCode: 23, output: 'STATUS: OK\nRESULT: complete\n' } })
    const events = await consume(new CustomAgentAdapter({ toolPolicy: createEvalToolPolicy(6) }), input({ toolNames: ['bash'] }))
    expect(events.find((event) => event.type === 'tool.result')).toMatchObject({
      result: { exitCode: 23, output: 'STATUS: OK\nRESULT: complete\n' }, isError: false,
    })
  })

  const singleStream = {
    cwd: '/workspace', command: 'pwd', exitCode: 0, status: 'completed', isError: false,
    timedOut: false, aborted: false, signal: null, truncated: false, stdoutTruncated: false, stderrTruncated: false,
    output: '/workspace\n', stdout: '/workspace\n', stderr: '',
  }

  it.each([false, true])('projects only complete single-stream Bash successes, isolated=%s', async isolated => {
    const execute = isolated ? vi.fn() : tools.execute
    const results = [
      { isError: false, value: singleStream },
      { isError: false, value: { ...singleStream, stdout: '', stderr: singleStream.output } },
      { isError: true, value: { ...singleStream, exitCode: 23, status: 'failed', isError: true, failure: { kind: 'nonzero_exit' } } },
      { isError: false, value: { ...singleStream, truncated: true, stdoutTruncated: true,
        ...(isolated ? { outputFiles: { status: 'unavailable' } } : { outputArchive: { status: 'unavailable' } }) } },
    ]
    for (const result of results) execute.mockResolvedValueOnce({ ok: true, ...result })
    fetchMock.mockResolvedValueOnce(exchangeResponse(results.map((_, i) => ({ id: 'cmd-' + i, command: 'pwd' })), 'batch'))
    const events = await consume(new CustomAgentAdapter({ contextBudgetEnabled: true, bashOutputArchiveEnabled: true }),
      input({ toolNames: ['bash'], executeIsolatedTool: isolated ? execute : undefined }))
    expect(execute).toHaveBeenCalledTimes(results.length)
    const observations = events.filter(event => event.type === 'tool.result')
    const request = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    const replies = request.messages.filter((message: RequestMessage) => message.role === 'tool')
    results.forEach(({ isError, value }, i) => {
      const { output, ...rest } = value
      expect(output).toBe('/workspace\n')
      expect(observations[i]).toMatchObject({ callId: 'cmd-' + i, result: value, isError })
      expect(replies[i]).toMatchObject({ tool_call_id: 'cmd-' + i, content: JSON.stringify(i < 2 ? rest : value) })
    })
  })

  it.each([
    ['another tool', {}, false, 'fs_read'],
    ['missing wrapper flag', {}, undefined, 'bash'],
    ['wrapper error', {}, true, 'bash'],
    ['legacy value', { stdout: undefined, stderr: undefined }, false, 'bash'],
    ['missing truncation flag', { stdoutTruncated: undefined }, false, 'bash'],
    ['missing interruption flag', { signal: undefined }, false, 'bash'],
    ['empty output', { output: '', stdout: '' }, false, 'bash'],
    ['mixed streams', { stderr: 'warning' }, false, 'bash'],
    ['annotation', { output: singleStream.output + '[STOPPED background processes]' }, false, 'bash'],
    ['whitespace mismatch', { output: '/workspace' }, false, 'bash'],
    ['nonzero exit', { exitCode: 23 }, false, 'bash'],
    ['failed status', { status: 'failed' }, false, 'bash'],
    ['error field', { isError: true }, false, 'bash'],
    ['failure metadata', { failure: { kind: 'timeout' } }, false, 'bash'],
    ['timeout', { timedOut: true }, false, 'bash'],
    ['abort', { aborted: true }, false, 'bash'],
    ['signal', { signal: 'SIGTERM' }, false, 'bash'],
    ['global truncation', { truncated: true }, false, 'bash'],
    ['pipe truncation', { stderrTruncated: true }, false, 'bash'],
  ] as const)('keeps the complete observation for %s', async (_label, patch, isError, name) => {
    const value = Object.freeze({ ...singleStream, ...patch })
    tools.execute.mockResolvedValueOnce({ ok: true, value, isError })
    fetchMock.mockResolvedValueOnce(toolResponse('tool_calls', name))
    const events = await consume(new CustomAgentAdapter(), input({ toolNames: [name] }))
    expect(events.find(event => event.type === 'tool.result')).toMatchObject({ result: value, isError: isError === true })
    const request = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(request.messages.find((message: RequestMessage) => message.role === 'tool')?.content).toBe(JSON.stringify(value))
  })

  it.each([true, false, undefined])('translates obtained-result error metadata %s without discarding value or stopping the tool loop', async (isError) => {
    const value = { exitCode: 23, output: 'STATUS: OK\nRESULT: complete\n', status: 'failed', isError: true,
      failure: { kind: 'nonzero_exit', message: 'Command exited with nonzero exit code 23.' } }
    tools.execute.mockResolvedValueOnce({ ok: true, value, ...(isError === undefined ? {} : { isError }) })
    fetchMock.mockResolvedValueOnce(toolResponse())

    const events = await consume(new CustomAgentAdapter(), input({ toolNames: ['bash'] }))

    expect(events.find((event) => event.type === 'tool.result')).toMatchObject({ result: value, isError: isError === true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const request = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
    expect(request.messages.find((message: { role: string }) => message.role === 'tool')).toMatchObject({
      tool_call_id: 'call-tool', content: JSON.stringify(value),
    })
  })

  it('keeps transport failures classified as errors', async () => {
    tools.execute.mockResolvedValueOnce({ ok: false, error: 'Fixture unavailable' })
    fetchMock.mockResolvedValueOnce(toolResponse())

    const events = await consume(new CustomAgentAdapter(), input({ toolNames: ['bash'] }))

    expect(events.find((event) => event.type === 'tool.result')).toMatchObject({
      result: { error: 'Fixture unavailable' }, isError: true,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps the fallback finite and retains usage when iteration exhaustion fails', async () => {
    fetchMock.mockImplementation(async () => toolResponse())
    const events: StreamEvent[] = []
    const run = async () => {
      for await (const event of new CustomAgentAdapter().stream(input({ toolNames: ['bash'] }), new AbortController().signal)) events.push(event)
    }
    await expect(run()).rejects.toMatchObject({ code: 'iteration_limit', turns: DEFAULT_CUSTOM_MAX_TURNS, maxTurns: DEFAULT_CUSTOM_MAX_TURNS })
    expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_CUSTOM_MAX_TURNS)
    expect(tools.execute).toHaveBeenCalledTimes(DEFAULT_CUSTOM_MAX_TURNS)
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: { inputTokens: 320, outputTokens: 64 } })
  })

  it('honors an explicit turn limit and reports exhaustion instead of normal completion', async () => {
    fetchMock.mockImplementation(async () => toolResponse())
    await expect(consume(new CustomAgentAdapter({ maxTurns: 2 }), input({ toolNames: ['bash'] })))
      .rejects.toMatchObject({ code: 'iteration_limit', message: expect.stringMatching(/^iteration_limit:/), turns: 2, maxTurns: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(tools.execute).toHaveBeenCalledTimes(2)
  })

  it('allows voluntary stop on the final configured turn', async () => {
    fetchMock.mockResolvedValueOnce(toolResponse())
    await expect(consume(new CustomAgentAdapter({ maxTurns: 2 }), input({ toolNames: ['bash'] }))).resolves.toBeDefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(tools.execute).toHaveBeenCalledTimes(1)
  })

  it('does not prepare a correction when a normal stop uses the final configured turn', async () => {
    const prepare = vi.fn()
    const stream = new CustomAgentAdapter({ maxTurns: 1 }).stream(
      input({ toolNames: ['fs_write'] }), new AbortController().signal, prepare,
    )
    const events: StreamEvent[] = []
    for await (const event of stream) events.push(event)
    expect(prepare).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(events.at(-1)?.type).toBe('run.usage')
  })

  it('does not automatically retry an unavailable correction request', async () => {
    fetchMock.mockResolvedValueOnce(done()).mockResolvedValueOnce(new Response('{}', { status: 429 }))
    const stream = new CustomAgentAdapter().stream(
      input({ toolNames: ['fs_write'] }), new AbortController().signal,
      async () => ({ feedback: 'Fix the draft', allowWrite: async () => true }),
    )
    const events: StreamEvent[] = []
    for await (const event of stream) events.push(event)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(tools.execute).not.toHaveBeenCalled()
    expect(events.at(-1)?.type).toBe('run.usage')
  })

  it.each([1, 2])('applies the existing %i-call budget to the entire isolated correction batch', async maxCalls => {
    fetchMock.mockResolvedValueOnce(done()).mockResolvedValueOnce(exchangeResponse([
      { id: 'fix-first', command: 'first' }, { id: 'fix-second', command: 'second' },
    ], 'Fix both drafts'))
    const executeBash = vi.fn().mockResolvedValue({ ok: true, value: {} })
    const executeIsolatedTool = vi.fn()
    const confirmBatch = vi.fn()
    const adapter = new CustomAgentAdapter({ maxTurns: 2, toolPolicy: createEvalToolPolicy(maxCalls) })
    const stream = adapter.stream(input({ toolNames: ['bash'], executeIsolatedTool }), new AbortController().signal,
      async () => ({ feedback: 'Repair the drafts', executeBash, confirmBatch }))
    const events: StreamEvent[] = []
    for await (const event of stream) events.push(event)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(executeIsolatedTool).not.toHaveBeenCalled()
    expect(tools.execute).not.toHaveBeenCalled()
    expect(executeBash).toHaveBeenCalledTimes(maxCalls)
    expect(confirmBatch).toHaveBeenCalledTimes(maxCalls === 2 ? 1 : 0)
    expect(events.filter(event => event.type === 'tool.call')).toHaveLength(maxCalls)
    expect(events.at(-1)?.type).toBe('run.usage')
  })

  it('preserves an isolated draft on an unavailable correction response without executing or retrying', async () => {
    fetchMock.mockResolvedValueOnce(done()).mockResolvedValueOnce(new Response('{}', { status: 429 }))
    const action = { feedback: 'Fix the draft', executeBash: vi.fn(), confirmBatch: vi.fn() }
    const adapter = new CustomAgentAdapter({ maxTurns: 3 })
    const stream = adapter.stream(input({ toolNames: ['bash'], executeIsolatedTool: vi.fn() }),
      new AbortController().signal, async () => action)
    const events: StreamEvent[] = []
    for await (const event of stream) events.push(event)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(action.executeBash).not.toHaveBeenCalled()
    expect(action.confirmBatch).not.toHaveBeenCalled()
    expect(events.at(-1)?.type).toBe('run.usage')
  })

  it('uses environment configuration unless a runtime override is supplied', async () => {
    vi.stubEnv('AGENTHUB_CUSTOM_MAX_TURNS', '1')
    fetchMock.mockImplementation(async () => toolResponse())
    await expect(consume(new CustomAgentAdapter(), input({ toolNames: ['bash'] }))).rejects.toMatchObject({ maxTurns: 1 })
    vi.stubEnv('AGENTHUB_CUSTOM_MAX_TURNS', 'invalid')
    await expect(consume(new CustomAgentAdapter({ maxTurns: 2 }), input({ toolNames: ['bash'] }))).rejects.toMatchObject({ maxTurns: 2 })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_001])('rejects invalid runtime maxTurns %s before requests', (maxTurns) => {
    expect(() => new CustomAgentAdapter({ maxTurns })).toThrow(/maxTurns/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['', 'invalid', '0', '-1', '1.5', '10001'])('rejects invalid environment maxTurns %s before requests', (maxTurns) => {
    vi.stubEnv('AGENTHUB_CUSTOM_MAX_TURNS', maxTurns)
    expect(() => new CustomAgentAdapter()).toThrow(/AGENTHUB_CUSTOM_MAX_TURNS/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not execute truncated tool arguments as a completed task', async () => {
    fetchMock.mockResolvedValueOnce(toolResponse('length'))
    await expect(consume(new CustomAgentAdapter(), input({ toolNames: ['bash'] })))
      .rejects.toMatchObject({ code: 'output_limit', message: expect.stringMatching(/^output_limit:/) })
    expect(tools.execute).not.toHaveBeenCalled()
  })

  it.each(['length', 'content_filter', null])('does not treat finish reason %s without tools as voluntary completion', async (finishReason) => {
    fetchMock.mockResolvedValueOnce(response([chunk([{ index: 0, delta: { content: 'Partial' }, finish_reason: finishReason }])]))
    const code = finishReason === 'length' ? 'output_limit' : finishReason === 'content_filter' ? 'content_filter' : 'model_interrupted'
    await expect(consume(new CustomAgentAdapter())).rejects.toMatchObject({ code })
  })

  it.each(['stop', 'tool_calls'])('rejects an incomplete tool delta with finish reason %s instead of dropping it', async (finishReason) => {
    fetchMock.mockResolvedValueOnce(response([chunk([{ index: 0, delta: {
      tool_calls: [{ index: 0, id: 'incomplete-call', type: 'function', function: { arguments: '{}' } }],
    }, finish_reason: finishReason }])]))
    await expect(consume(new CustomAgentAdapter(), input({ toolNames: ['bash'] }))).rejects.toMatchObject({ code: 'model_interrupted' })
    expect(tools.execute).not.toHaveBeenCalled()
  })

  it('does not misclassify cancellation during the final tool as iteration exhaustion', async () => {
    const controller = new AbortController()
    fetchMock.mockResolvedValueOnce(toolResponse())
    tools.execute.mockImplementationOnce(async () => {
      controller.abort()
      return { ok: true, value: 'cancelled' }
    })
    await expect(consume(new CustomAgentAdapter({ maxTurns: 1 }), input({ toolNames: ['bash'] }), controller.signal)).resolves.toBeDefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps counters independent for concurrent runs sharing an adapter', async () => {
    fetchMock.mockImplementation(async () => toolResponse())
    const adapter = new CustomAgentAdapter({ maxTurns: 2 })
    const outcomes = await Promise.allSettled([consume(adapter, input({ runId: 'a', toolNames: ['bash'] })), consume(adapter, input({ runId: 'b', toolNames: ['bash'] }))])
    expect(outcomes.every((outcome) => outcome.status === 'rejected' && outcome.reason instanceof CustomAgentTerminationError && outcome.reason.turns === 2)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('preserves normal request parameters and default SDK retries when no policy is supplied', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"message":"busy","type":"rate_limit_error"}}', {
      status: 429, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' },
    }))
    await consume(new CustomAgentAdapter())
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string)
    expect(body).toMatchObject({ model: 'gpt-6-luna', stream: true, stream_options: { include_usage: true } })
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('max_completion_tokens')
    expect(fetchMock.mock.calls[0][1]?.redirect).not.toBe('error')
    expect(sdk.clients).toEqual([{ provided: false, timeout: undefined, effectiveTimeout: 600_000 }])
  })

  it('passes an explicit request timeout to the SDK while retaining the caller abort signal', async () => {
    const controller = new AbortController()
    await consume(new CustomAgentAdapter({ requestTimeoutMs: 1_200_000 }), input(), controller.signal)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(sdk.clients).toEqual([{ provided: true, timeout: 1_200_000, effectiveTimeout: 1_200_000 }])
    expect(fetchMock.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_CUSTOM_REQUEST_TIMEOUT_MS+1])(
    'rejects invalid programmatic requestTimeoutMs %s before requests', (requestTimeoutMs) => {
      expect(() => new CustomAgentAdapter({ requestTimeoutMs })).toThrow(/requestTimeoutMs/)
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  it('accepts the timer-domain boundaries without changing the default for omitted options', () => {
    expect(() => new CustomAgentAdapter({ requestTimeoutMs: 1 })).not.toThrow()
    expect(() => new CustomAgentAdapter({ requestTimeoutMs: MAX_CUSTOM_REQUEST_TIMEOUT_MS })).not.toThrow()
    expect(() => new CustomAgentAdapter()).not.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('applies completion settings and enforces eight actual requests across concurrent runs', async () => {
    const observations: CustomRequestObservation[] = []
    const adapter = new CustomAgentAdapter(createEvalRequestPolicy({}, (observation) => observations.push(observation)))
    const attempts = await Promise.allSettled(Array.from({ length: 9 }, (_, n) => consume(adapter, input({ runId: `run-${n}` }))))
    expect(fetchMock).toHaveBeenCalledTimes(8)
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(8)
    const rejected = attempts.find((attempt) => attempt.status === 'rejected')
    expect(rejected?.status === 'rejected' && rejected.reason).toBeInstanceOf(EvalBudgetExceededError)
    expect(observations.map((observation) => observation.sequence).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string)
    expect(body).toMatchObject({ reasoning_effort: 'none', max_completion_tokens: 2048 })
    expect(fetchMock.mock.calls.every(([, options]) => options?.redirect === 'error')).toBe(true)
  })

  it('rejects an oversized serialized body before transport and preserves the budget error', async () => {
    const observations = vi.fn()
    await expect(consume(new CustomAgentAdapter(createEvalRequestPolicy({}, observations)), input({ prompt: '中'.repeat(24000) })))
      .rejects.toMatchObject({ code: 'budget_exhausted' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(observations).not.toHaveBeenCalled()
  })

  it('forwards an explicitly larger output budget and allows serialized requests above the original 64KiB limit', async () => {
    const adapter = new CustomAgentAdapter(createEvalRequestPolicy({ maxCompletionTokens: 8192, maxRequestBytes: 256 * 1024, maxTotalRequestBytes: 4 * 1024 * 1024 }))
    await consume(adapter, input({ prompt: 'a'.repeat(80_000) }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = fetchMock.mock.calls[0][1]!.body as string
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(64 * 1024)
    expect(JSON.parse(body)).toMatchObject({ max_completion_tokens: 8192, reasoning_effort: 'none' })
  })

  it('disables SDK retries for failed evaluation HTTP requests and records unknown usage', async () => {
    fetchMock.mockResolvedValue(new Response('{"error":{"message":"busy","type":"rate_limit_error"}}', {
      status: 429, headers: { 'content-type': 'application/json' },
    }))
    const observations: CustomRequestObservation[] = []
    await expect(consume(new CustomAgentAdapter(createEvalRequestPolicy({}, (value) => observations.push(value))))).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({ status: 'failed', httpStatus: 429, usageComplete: false })
    expect(Object.values(observations[0].usage)).toEqual([null, null, null, null, null])
    expect(JSON.stringify(observations)).not.toContain('not-a-real-key')
  })

  it('retains planning usage before a consumer stops at plan_tasks, without overwriting later requests', async () => {
    fetchMock.mockResolvedValueOnce(response([
      chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-plan', type: 'function', function: { name: 'plan_tasks', arguments: '{}' } }] }, finish_reason: 'tool_calls' }]),
      chunk([], { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 0 } }),
    ]))
    const observations: CustomRequestObservation[] = []
    const adapter = new CustomAgentAdapter({ ...createEvalRequestPolicy({}, (value) => observations.push(value)), maxTurns: 1 })
    for await (const event of adapter.stream(input({ toolNames: ['plan_tasks'] }), new AbortController().signal)) {
      if (event.type === 'tool.call') {
        expect(observations).toHaveLength(1)
        break
      }
    }
    expect(tools.execute).not.toHaveBeenCalled()
    await consume(adapter)
    expect(observations).toHaveLength(2)
    expect(observations[0]).toMatchObject({
      sequence: 1, status: 'completed', requestId: 'req-public-test', responseId: 'chatcmpl-test',
      responseModel: 'gpt-6-luna-test', systemFingerprint: 'fp-test', usageComplete: true,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheCreationTokens: null, reasoningTokens: 0 },
    })
    expect(observations[1]).toMatchObject({ sequence: 2, usageComplete: false })
  })

  it('records interrupted partial streams as usage-unknown when the consumer returns early', async () => {
    fetchMock.mockResolvedValueOnce(response([
      chunk([{ index: 0, delta: { content: 'Partial' }, finish_reason: null }]),
      chunk([], { prompt_tokens: 9, completion_tokens: 1 }),
    ]))
    const observations: CustomRequestObservation[] = []
    const adapter = new CustomAgentAdapter(createEvalRequestPolicy({}, (value) => observations.push(value)))
    for await (const event of adapter.stream(input(), new AbortController().signal)) {
      if (event.type === 'part.delta') break
    }
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({ status: 'interrupted', usageComplete: false, usage: { inputTokens: null, outputTokens: null } })
  })

  it('passes AbortSignal to transport and records an aborted request without retrying', async () => {
    const controller = new AbortController()
    fetchMock.mockImplementation(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      controller.abort()
      expect(init?.signal?.aborted).toBe(true)
      throw new DOMException('Aborted', 'AbortError')
    })
    const observations: CustomRequestObservation[] = []
    await expect(consume(new CustomAgentAdapter(createEvalRequestPolicy({}, (value) => observations.push(value))), input(), controller.signal)).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({ status: 'aborted', usageComplete: false })
  })

  it.each([false, true])('counts split/repeated usage once per response with observer=%s', async (observed) => {
    const observations: CustomRequestObservation[] = []
    fetchMock.mockResolvedValueOnce(response([
      chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'cache-tool', type: 'function',
        function: { name: 'bash', arguments: '{"command":"pwd"}' } }] }, finish_reason: 'tool_calls' }]),
      chunk([], { prompt_tokens: 100, input_tokens_details: { cache_creation_tokens: 30 } }),
      chunk([], { completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 },
        completion_tokens_details: { reasoning_tokens: 0 } }),
      chunk([], { prompt_tokens: 100, completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 } }),
      chunk([], { prompt_tokens: null, cache_write_input_tokens: -1 }),
    ])).mockResolvedValueOnce(response([
      chunk([{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }]),
      chunk([], { prompt_tokens: 60, completion_tokens: 10, prompt_cache_hit_tokens: 9,
        cache_write_input_tokens: 5, completion_tokens_details: { reasoning_tokens: 0 } }),
      chunk([], { prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }),
      chunk([], { prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }),
    ]))
    const adapter = new CustomAgentAdapter(observed
      ? createEvalRequestPolicy({}, (value) => observations.push(value)) : {})
    const events = await consume(adapter, input({ toolNames: ['bash'] }))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(tools.execute).toHaveBeenCalledOnce()
    expect(events.filter((event) => event.type === 'message.usage').map((event) => event.usage)).toEqual([
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, inputTokensIncludeCache: true },
      { inputTokens: 60, outputTokens: 10, cacheReadTokens: 0, inputTokensIncludeCache: true },
    ])
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: {
      inputTokens: 160, outputTokens: 30, cacheReadTokens: 40, cacheCreationTokens: 30,
      lastInputTokens: 60, inputTokensIncludeCache: true,
    } })
    if (observed) {
      expect(observations).toHaveLength(2)
      expect(observations.map((observation) => observation.usage)).toEqual([
        { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheCreationTokens: 30, reasoningTokens: 0 },
        { inputTokens: 60, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 },
      ])
      expect(observations.every((observation) => observation.usageComplete)).toBe(true)
    } else expect(observations).toHaveLength(0)
  })

  it('retains a previous known prompt length when the later response has no input observation', async () => {
    const observations: CustomRequestObservation[] = []
    fetchMock.mockResolvedValueOnce(response([
      chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'unknown-input-tool', type: 'function',
        function: { name: 'bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }]),
      chunk([], { prompt_tokens: 11, completion_tokens: 3 }),
    ])).mockResolvedValueOnce(response([
      chunk([{ index: 0, delta: { content: 'Done' }, finish_reason: 'stop' }]),
      chunk([], { completion_tokens: 4, cache_write_input_tokens: 20 }),
    ]))
    const events = await consume(new CustomAgentAdapter(createEvalRequestPolicy({}, (value) => observations.push(value))),
      input({ toolNames: ['bash'] }))
    expect(observations[1]).toMatchObject({ usageComplete: false, usage: {
      inputTokens: null, outputTokens: 4, cacheReadTokens: null, cacheCreationTokens: 20,
    } })
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: {
      inputTokens: 11, outputTokens: 7, cacheReadTokens: 0, cacheCreationTokens: 20,
      lastInputTokens: 11, inputTokensIncludeCache: true,
    } })
  })

  it('keeps request unknowns null while preserving numeric production compatibility when usage is absent', async () => {
    const observations: CustomRequestObservation[] = []
    const events = await consume(new CustomAgentAdapter(createEvalRequestPolicy({}, (value) => observations.push(value))))
    expect(observations[0]).toMatchObject({ usageComplete: false,
      usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null, reasoningTokens: null } })
    expect(events.filter((event) => event.type === 'message.usage')).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: {
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      lastInputTokens: 0, inputTokensIncludeCache: true,
    } })
  })

  it('preserves available cache counters before reporting an output-limit failure', async () => {
    fetchMock.mockResolvedValue(response([
      chunk([{ index: 0, delta: { content: 'Truncated' }, finish_reason: 'length' }]),
      chunk([], { prompt_tokens: 40, completion_tokens: 7,
        prompt_tokens_details: { cached_tokens: 10, cache_creation_tokens: 5 } }),
    ]))
    const events: StreamEvent[] = []
    const run = async () => {
      for await (const event of new CustomAgentAdapter().stream(input(), new AbortController().signal)) events.push(event)
    }
    await expect(run()).rejects.toMatchObject({ code: 'output_limit' })
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: {
      inputTokens: 40, outputTokens: 7, cacheReadTokens: 10, cacheCreationTokens: 5, inputTokensIncludeCache: true,
    } })
  })

  it('retains an already observed cache snapshot if a consumer aborts a partial stream', async () => {
    const controller = new AbortController()
    const observations: CustomRequestObservation[] = []
    fetchMock.mockResolvedValue(response([
      chunk([], { prompt_tokens: 100, completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 } }),
      chunk([{ index: 0, delta: { content: 'Partial' }, finish_reason: null }]),
      chunk([{ index: 0, delta: { content: 'Not consumed' }, finish_reason: 'stop' }]),
    ]))
    const adapter = new CustomAgentAdapter(createEvalRequestPolicy({}, (value) => observations.push(value)))
    for await (const event of adapter.stream(input(), controller.signal)) {
      if (event.type === 'part.delta') {
        controller.abort()
        break
      }
    }
    expect(observations).toHaveLength(1)
    expect(observations[0]).toMatchObject({ status: 'aborted', usageComplete: true,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheCreationTokens: 30 } })
  })

  it.each([undefined, false, true])('keeps multi-tool exchanges, reused IDs and failure evidence coherent with contextBudgetEnabled=%s', async (contextBudgetEnabled) => {
    const values = [
      { output: 'OLDER_A:' + 'a'.repeat(3000), exitCode: 0 },
      { output: 'OLDER_B:' + 'b'.repeat(3000), exitCode: 0 },
      { output: 'PROTECTED_FAILURE:' + 'f'.repeat(6000), exitCode: 23, isError: true, status: 'failed',
        failure: { kind: 'nonzero_exit', message: 'Command exited with nonzero exit code 23.' } },
      { output: 'LATEST_A:' + 'c'.repeat(2000), exitCode: 0 },
      { output: 'LATEST_B:' + 'd'.repeat(2000), exitCode: 0 },
    ]
    for (const value of values) tools.execute.mockResolvedValueOnce({ ok: true, value, isError: value.exitCode !== 0 })
    fetchMock.mockResolvedValueOnce(exchangeResponse([
      { id: 'reused-call', command: 'older-a' }, { id: 'older-sibling', command: 'older-b' },
    ], 'OLDER_REASONING'))
      .mockResolvedValueOnce(exchangeResponse([{ id: 'failure-call', command: 'fails' }], 'FAILURE_REASONING'))
      .mockResolvedValueOnce(exchangeResponse([
        { id: 'reused-call', command: 'latest-a' }, { id: 'latest-sibling', command: 'latest-b' },
      ], 'LATEST_REASONING'))

    const events = await consume(new CustomAgentAdapter({ contextBudgetEnabled }), input({
      modelId: 'gpt-4', toolNames: ['bash'], systemPrompt: 'PROTECTED_SYSTEM', prompt: 'PROTECTED_CURRENT_USER',
      history: [{ role: 'assistant', content: 'PROTECTED_SUPPLIED_HISTORY' }],
    }))

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(tools.execute).toHaveBeenCalledTimes(5)
    const finalRequest = JSON.parse(String(fetchMock.mock.calls[3][1]?.body)) as { messages: RequestMessage[] }
    const messages = finalRequest.messages
    expect(messages.slice(0, 3)).toEqual([
      { role: 'system', content: 'PROTECTED_SYSTEM' },
      { role: 'assistant', content: 'PROTECTED_SUPPLIED_HISTORY' },
      { role: 'user', content: 'PROTECTED_CURRENT_USER' },
    ])
    if (contextBudgetEnabled) {
      expect(JSON.stringify(messages)).not.toContain('OLDER_')
      expect(messages.map((message) => message.role)).toEqual([
        'system', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'tool', 'tool',
      ])
    } else {
      expect(messages.filter((message) => message.role === 'tool')).toHaveLength(5)
      expect(JSON.stringify(messages)).toContain('OLDER_REASONING')
    }
    const retained = messages.slice(-5)
    expect(retained[0]).toMatchObject({ role: 'assistant', reasoning_content: 'FAILURE_REASONING',
      tool_calls: [{ id: 'failure-call' }] })
    expect(retained[1]).toEqual({ role: 'tool', tool_call_id: 'failure-call', content: JSON.stringify(values[2]) })
    expect(retained[2]).toMatchObject({ role: 'assistant', reasoning_content: 'LATEST_REASONING', tool_calls: [
      { id: 'reused-call', function: { arguments: JSON.stringify({ command: 'latest-a' }) } },
      { id: 'latest-sibling', function: { arguments: JSON.stringify({ command: 'latest-b' }) } },
    ] })
    expect(retained.slice(3)).toEqual(values.slice(3).map((value, index) => ({
      role: 'tool', tool_call_id: ['reused-call', 'latest-sibling'][index], content: JSON.stringify(value),
    })))
    const nativeResults = events.filter((event) => event.type === 'tool.result')
    expect(nativeResults.map((event) => event.result)).toEqual(values)
    expect(nativeResults.map((event) => event.isError)).toEqual([false, false, true, false, false])
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: { inputTokens: 30, outputTokens: 6 } })
  })

  describe('automatic file task progress', () => {
    const fileTaskPlan: NonNullable<AdapterInput['fileTaskPlan']> = {
      intent: 'create',
      targets: [{ path: 'out.json', format: 'json' }],
      requirements: [
        { kind: 'value', path: 'out.json', field: 'count', value: 3, requirement: 'count must equal 3' },
        { kind: 'unsupported', requirement: 'FREE_TEXT', reason: 'RAW_REASON' },
      ],
    }
    const body = (index: number) => JSON.parse(String(fetchMock.mock.calls[index][1]?.body))
    const progress = (index: number) => {
      const messages = body(index).messages as RequestMessage[]
      const notes = messages.filter(message => message.content?.startsWith('<file_task_progress>'))
      expect(notes).toHaveLength(1)
      expect(messages.at(-1)).toEqual(notes[0])
      expect(notes[0].role).toBe('user')
      const text = notes[0].content!
      expect(text).toContain('await verification')
      expect(text).not.toMatch(/FREE_TEXT|RAW_|PRIVATE|accepted|passed/)
      return JSON.parse(text.split('\n')[2])
    }

    it('keeps observations when T02 drops a whole batch and snapshots exactly one replaceable note', async () => {
      const first = response([chunk([{ delta: { tool_calls: [
        { index: 0, id: 'write', type: 'function', function: { name: 'fs_write', arguments: '{"path":"out.json","content":"PRIVATE"}' } },
        { index: 1, id: 'probe', type: 'function', function: { name: 'bash', arguments: '{"command":"PRIVATE"}' } },
      ] }, finish_reason: 'tool_calls' }])])
      fetchMock.mockResolvedValueOnce(first).mockResolvedValueOnce(toolResponse()).mockResolvedValueOnce(toolResponse())
      tools.execute.mockResolvedValueOnce({ ok: true, value: { absolutePath: '/app/out.json', applied: 'auto' } })
        .mockResolvedValueOnce({ ok: true, value: { exitCode: 0, output: 'PRIVATE' + 'a'.repeat(8000) } })
        .mockResolvedValueOnce({ ok: true, isError: true, value: { exitCode: 23, output: 'PRIVATE' + 'b'.repeat(7000) } })
        .mockResolvedValueOnce({ ok: false, error: 'PRIVATE error' })
      const snapshots: string[] = []
      const events = await consume(new CustomAgentAdapter({ contextBudgetEnabled: true }), input({
        modelId: 'gpt-4', fileTaskPlan, toolNames: ['fs_write', 'bash'],
        recordCustomProjection: projection => snapshots.push(JSON.stringify(projection.parameters)),
      }))
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(snapshots.map(text => JSON.parse(text))).toEqual([0, 1, 2, 3].map(body))
      expect(snapshots.slice(0, 2).join('')).not.toContain('file_task_progress')
      expect(body(2).messages.map((message: RequestMessage) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
      expect(body(2).messages[1].content).toBe('Complete the task')
      expect(progress(2)).toEqual({
        intent: 'create', targets: [{ path: 'out.json', format: 'json', fsWriteObserved: true }],
        pending: [{ kind: 'value', path: 'out.json', field: 'count', value: 3 }], unsupported: 1,
        tools: { succeeded: 2, failed: 1 },
      })
      expect(progress(3).tools).toEqual({ succeeded: 2, failed: 2 })
      expect(JSON.stringify(events)).not.toContain('file_task_progress')
      expect(events.filter(e => e.type === 'tool.result')).toHaveLength(4)
    })

    it.each([false, true])('skips the note instead of displacing evidence, budget=%s', async contextBudgetEnabled => {
      const run = async (length: number, withPlan: boolean) => {
        fetchMock.mockResolvedValueOnce(toolResponse()).mockResolvedValueOnce(toolResponse())
        tools.execute.mockResolvedValueOnce({ ok: true, value: { exitCode: 0 } })
          .mockResolvedValueOnce({ ok: true, value: { exitCode: 0, output: 'x'.repeat(length) } })
        await consume(new CustomAgentAdapter({ contextBudgetEnabled }), input({
          modelId: 'gpt-4', toolNames: ['bash'], fileTaskPlan: withPlan ? fileTaskPlan : undefined,
        }))
        return body(fetchMock.mock.calls.length - 1)
      }
      const small = await run(0, false)
      const budget = createCustomContextBudget('openai', 'gpt-4', small.tools)
      const cost = small.messages.map(estimateMessageTokens).reduce((a: number, b: number) => a + b, budget.toolTokens)
      const length = 4 * (budget.maxInputTokens - cost - 1)
      const control = await run(length, false)
      expect(control.messages.filter((message: RequestMessage) => message.role === 'tool')).toHaveLength(2)
      expect(await run(length, true)).toEqual(control)
    })

    it('bounds the wire bytes, escapes tags, and keeps isolated writes scoped to this run', async () => {
      const adapter = new CustomAgentAdapter()
      const plan = { ...fileTaskPlan, requirements: Array.from({ length: 30 }, () => ({
        kind: 'value' as const, path: 'out.json', field: 'note', value: '</file_task_progress>' + '测试'.repeat(50), requirement: 'RAW_',
      })) }
      for (const [index, absolutePath] of ['/workspace/out.json', '/other/out.json'].entries()) {
        const executeIsolatedTool = vi.fn().mockResolvedValueOnce({ ok: true, value: { absolutePath, applied: 'auto' } })
          .mockResolvedValueOnce({ ok: true, value: { exitCode: 0, timedOut: true, output: 'PRIVATE' } })
        fetchMock.mockResolvedValueOnce(toolResponse('tool_calls', 'fs_write')).mockResolvedValueOnce(toolResponse())
        await consume(adapter, input({ runId: 'isolated-' + index, executeIsolatedTool, workspacePath: '/workspace',
          toolNames: ['fs_write', 'bash'], fileTaskPlan: plan }))
        const last = fetchMock.mock.calls.length - 1
        const message = body(last).messages.at(-1)
        expect(Buffer.byteLength(JSON.stringify(message)) + 1).toBeLessThanOrEqual(2048)
        expect(message.content.match(/<\/file_task_progress>/g)).toHaveLength(1)
        const note = progress(last)
        expect(note.pending.length).toBeGreaterThan(0)
        expect(note.omitted).toBe(30 - note.pending.length)
        expect(note.targets[0].fsWriteObserved).toBe(index === 0 ? true : undefined)
        expect(note.tools).toEqual({ succeeded: 1, failed: 1 })
      }
    })

    it('distinguishes denied calls from executed failures without revealing tool arguments', async () => {
      fetchMock.mockResolvedValueOnce(toolResponse('tool_calls', 'PRIVATE'))
        .mockResolvedValueOnce(toolResponse('tool_calls', 'PRIVATE'))
      await consume(new CustomAgentAdapter(), input({ toolNames: ['bash'], fileTaskPlan }))
      expect(progress(2).tools).toEqual({ succeeded: 0, failed: 0, denied: 2 })
      expect(tools.execute).not.toHaveBeenCalled()
    })

    it('does not affect explicit evaluation requests or requests without an automatic plan', async () => {
      for (const evaluation of [false, true]) {
        fetchMock.mockResolvedValueOnce(toolResponse()).mockResolvedValueOnce(toolResponse())
        await consume(new CustomAgentAdapter(evaluation ? createEvalRequestPolicy() : {}), input({
          toolNames: ['bash'], fileTaskPlan: evaluation ? fileTaskPlan : undefined,
        }))
      }
      expect(fetchMock).toHaveBeenCalledTimes(6)
      for (const [, options] of fetchMock.mock.calls) expect(String(options?.body)).not.toContain('file_task_progress')
    })

    it('keeps the correction turn restricted to the existing feedback', async () => {
      fetchMock.mockResolvedValueOnce(toolResponse()).mockResolvedValueOnce(toolResponse()).mockResolvedValueOnce(done())
      const stream = new CustomAgentAdapter({ contextBudgetEnabled: true }).stream(
        input({ fileTaskPlan, toolNames: ['bash', 'fs_write'] }), new AbortController().signal,
        async () => ({ feedback: 'Fix out.json only', allowWrite: async () => false }),
      )
      const events: StreamEvent[] = []
      for await (const event of stream) events.push(event)
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(progress(2).targets).toEqual(fileTaskPlan.targets)
      expect(JSON.stringify(body(3))).not.toContain('file_task_progress')
      expect(body(3).messages.at(-1)).toEqual({ role: 'user', content: 'Fix out.json only' })
      expect(body(3).tools).toMatchObject([{ function: { name: 'fs_write' } }])
      expect(events.at(-1)).toMatchObject({ type: 'run.usage' })
    })
  })

  it('rejects an oversized protected prefix before SDK fetch or request-budget admission', async () => {
    const options = createEvalRequestPolicy()
    const beforeRequest = vi.spyOn(options.requestPolicy!, 'beforeRequest')
    await expect(consume(new CustomAgentAdapter({ ...options, contextBudgetEnabled: true }), input({
      modelId: 'gpt-4', systemPrompt: 'x'.repeat(20_000),
    }))).rejects.toMatchObject({ code: 'context_budget_exhausted', message: expect.stringMatching(/^context_budget_exhausted:/) })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(beforeRequest).not.toHaveBeenCalled()
    expect(tools.execute).not.toHaveBeenCalled()
  })

  it('keeps the last failed tool observation and usage when protected context cannot fit the next request', async () => {
    const value = { exitCode: 23, output: 'failed observation:' + 'x'.repeat(20_000),
      status: 'failed', isError: true, failure: { kind: 'nonzero_exit', message: 'Command exited with nonzero exit code 23.' } }
    tools.execute.mockResolvedValueOnce({ ok: true, value, isError: true })
    fetchMock.mockResolvedValueOnce(toolResponse())
    const observations: CustomRequestObservation[] = []
    const options = createEvalRequestPolicy({}, (observation) => observations.push(observation))
    const beforeRequest = vi.spyOn(options.requestPolicy!, 'beforeRequest')
    const events: StreamEvent[] = []
    const run = async () => {
      for await (const event of new CustomAgentAdapter({ ...options, contextBudgetEnabled: true })
        .stream(input({ modelId: 'gpt-4', toolNames: ['bash'] }), new AbortController().signal)) events.push(event)
    }

    await expect(run()).rejects.toMatchObject({ code: 'context_budget_exhausted' })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(beforeRequest).toHaveBeenCalledOnce()
    expect(observations).toHaveLength(1)
    expect(events.filter((event) => event.type === 'tool.result')).toEqual([
      expect.objectContaining({ result: value, isError: true }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'run.usage', usage: { inputTokens: 10, outputTokens: 2 } })
  })

  it('still rejects actual UTF-8 request bytes after an enabled context estimate fits', async () => {
    const options = createEvalRequestPolicy({ maxRequestBytes: 1024 })
    const beforeRequest = vi.spyOn(options.requestPolicy!, 'beforeRequest')
    await expect(consume(new CustomAgentAdapter({ ...options, contextBudgetEnabled: true }), input({
      modelId: 'gpt-4', prompt: '中'.repeat(1500),
    }))).rejects.toMatchObject({ code: 'budget_exhausted', message: 'budget_exhausted: request body exceeds byte limit' })
    expect(beforeRequest).toHaveBeenCalledOnce()
    expect(beforeRequest.mock.calls[0][1]).toBeGreaterThan(1024)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(tools.execute).not.toHaveBeenCalled()
  })
})
