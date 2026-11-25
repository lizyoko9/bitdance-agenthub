import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions'
import { expect, it, vi } from 'vitest'

import { createCustomContextBudget, trimCustomRunContext } from '@/server/adapters/custom-context-budget'
import { estimateTokens } from '@/shared/model-registry'
import type { StreamEvent } from '@/shared/types'

const output = process.env.AGENTHUB_CONTEXT_MEMORY_OUT
const readTurns = 16
const sourceBytes = 48_000
const repetitions = 3
const sourceText = 'x'.repeat(sourceBytes)
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

type ToolObservation = { callId: string; isError: boolean; bytes: number; sha256: string }
type RequestSample = {
  turn: number
  bytes: number
  approxTokens: number
  estimatedInputTokens: number
  inputBudget: number
  logicalMessages: number
  retainedToolResults: number
  retainedToolIds: string[]
  retainedErrorIds: string[]
  memory: NodeJS.MemoryUsage
}
type FixtureRun = {
  marker: string
  enabled: boolean
  errorTurn: number | null
  repetition: number
  requests: RequestSample[]
  attempts: { sequence: number; turn: number; attempt: number; bytes: number; status: string }[]
  toolResults: ToolObservation[]
  checkpoints: { phase: string; memory: NodeJS.MemoryUsage }[]
  terminal?: { status: string; error: string | null }
}
type WireMessage = {
  role: string
  content?: string | null
  tool_call_id?: string
  tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[]
}

function scriptedReply(turn: number, errorTurn: number | null): Response {
  const tool = turn <= readTurns
  const delta = tool ? { tool_calls: [{
    index: 0, id: `read-${String(turn).padStart(2, '0')}`, type: 'function',
    function: { name: 'fs_read', arguments: JSON.stringify({ path: turn === errorTurn ? 'absent.txt' : 'input.txt' }) },
  }] } : { content: 'Offline comparison completed.' }
  const chunk = { id: `offline-${turn}`, object: 'chat.completion.chunk',
    model: 'offline-context-budget-probe', created: 1,
    choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

it.skipIf(!output)('compares opt-in context budgeting on the same offline large-read trajectory', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'agenthub-context-budget-comparison-'))
  const fixtures = new Map<string, FixtureRun>()
  const byRunId = new Map<string, FixtureRun>()
  const runs: FixtureRun[] = []
  let sqlite: typeof import('@/db/client').sqlite | undefined
  let sequence = 0
  let fakeResponses = 0
  const collect = async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    globalThis.gc?.()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  vi.stubEnv('AGENTHUB_DATA_DIR', directory)
  vi.stubGlobal('fetch', async (target: string | URL | Request, init?: RequestInit) => {
    expect(String(target)).toBe('https://api.openai.com/v1/chat/completions')
    expect(typeof init?.body).toBe('string')
    const body = init?.body as string
    const request = JSON.parse(body) as { model: string; messages: WireMessage[]; tools: ChatCompletionTool[] }
    expect(request.model).toBe('offline-context-budget-probe')
    expect(request.tools.map(tool => tool.type === 'function' ? tool.function.name : tool.type))
      .toEqual(['fs_read', 'fs_write'])
    const messages = request.messages
    expect(messages[0].role).toBe('system')
    const marker = messages.findLast(message => message.role === 'user')?.content
    const run = typeof marker === 'string' ? fixtures.get(marker) : undefined
    if (!run) throw new Error('Unexpected offline comparison request')
    const retainedTools: ToolObservation[] = []
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]
      if (message.role === 'tool') throw new Error('Orphaned tool response in projected request')
      if (!message.tool_calls) continue
      expect(message.role).toBe('assistant')
      for (const call of message.tool_calls) {
        expect(call.type).toBe('function')
        expect(call.function.name).toBe('fs_read')
        const toolMessage = messages[++index]
        expect(toolMessage?.role).toBe('tool')
        expect(toolMessage.tool_call_id).toBe(call.id)
        expect(typeof toolMessage.content).toBe('string')
        const observed = run.toolResults.find(result => result.callId === call.id)
        if (!observed) throw new Error('Projected result lacks its prior native observation')
        expect(digest(toolMessage.content as string)).toBe(observed.sha256)
        retainedTools.push(observed)
      }
    }
    const turn = run.requests.length + 1
    if (turn > readTurns + 1) throw new Error('Unexpected extra comparison request')
    if (run.errorTurn !== null && turn > run.errorTurn) {
      expect(retainedTools.filter(result => result.isError).map(result => result.callId))
        .toEqual([`read-${String(run.errorTurn).padStart(2, '0')}`])
    }
    const budget = createCustomContextBudget('openai', request.model, request.tools)
    const estimate = trimCustomRunContext(messages as ChatCompletionMessageParam[], messages.length, [], budget)
    if (run.enabled) expect(estimate.fits).toBe(true)
    run.requests.push({ turn, bytes: Buffer.byteLength(body, 'utf8'), approxTokens: estimateTokens(body),
      estimatedInputTokens: estimate.estimatedInputTokens, inputBudget: budget.maxInputTokens,
      logicalMessages: messages.length, retainedToolResults: retainedTools.length,
      retainedToolIds: retainedTools.map(result => result.callId),
      retainedErrorIds: retainedTools.filter(result => result.isError).map(result => result.callId),
      memory: process.memoryUsage(),
    })
    fakeResponses++
    return scriptedReply(turn, run.errorTurn)
  })

  try {
    const [client, { createCustomAgent }, { createConversation, sendMessage, abortRun }, { eventBus },
      { CustomAgentAdapter }, { agentRegistry }, { getWorkspaceForConversation }] = await Promise.all([
      import('@/db/client'), import('@/server/agent-service'), import('@/server/conversation-service'),
      import('@/server/event-bus'), import('@/server/adapters/custom-agent-adapter'),
      import('@/server/adapters/registry'), import('@/server/fs-service'),
    ])
    sqlite = client.sqlite
    const agent = await createCustomAgent({
      name: 'Offline context comparison', avatar: 'M', description: 'Synthetic local transport only',
      capabilities: [], systemPrompt: 'Complete this test using the available tools.',
      modelProvider: 'openai', modelId: 'offline-context-budget-probe', skillIds: [],
      toolNames: ['fs_read', 'fs_write'], apiKey: 'scripted-placeholder-not-a-credential',
    })
    const execute = async (enabled: boolean, errorTurn: number | null, repetition: number) => {
      agentRegistry.register(new CustomAgentAdapter({
        maxTurns: readTurns + 1, maxRetries: 0, contextBudgetEnabled: enabled,
        requestPolicy: {
          beforeRequest: () => ++sequence,
          observe: observation => byRunId.get(observation.runId)?.attempts.push({
            sequence: observation.sequence, turn: observation.turn, attempt: observation.attempt,
            bytes: observation.bodyBytes, status: observation.status,
          }),
        },
      }))
      const conversation = await createConversation({ mode: 'single', agentIds: [agent.id] })
      const workspace = await getWorkspaceForConversation(conversation.id)
      if (!workspace) throw new Error('Missing comparison workspace')
      writeFileSync(path.join(workspace.rootPath, 'input.txt'), sourceText)
      const run: FixtureRun = {
        marker: `comparison-${String(runs.length + 1).padStart(3, '0')}`, enabled, errorTurn, repetition,
        requests: [], attempts: [], toolResults: [], checkpoints: [],
      }
      fixtures.set(run.marker, run)
      runs.push(run)
      const checkpoint = (phase: string) => run.checkpoints.push({ phase, memory: process.memoryUsage() })
      let settle!: (event: Extract<StreamEvent, { type: 'run.end' }>) => void
      const terminal = new Promise<Extract<StreamEvent, { type: 'run.end' }>>(resolve => { settle = resolve })
      const unsubscribe = eventBus.subscribe(({ event }) => {
        if (event.conversationId !== conversation.id) return
        if (event.type === 'run.start') byRunId.set(event.runId, run)
        if (event.type === 'tool.call') expect(event.toolName).toBe('fs_read')
        if (event.type === 'tool.result') {
          const serialized = JSON.stringify(event.result)
          run.toolResults.push({ callId: event.callId, isError: event.isError,
            bytes: Buffer.byteLength(serialized, 'utf8'), sha256: digest(serialized) })
          if (event.isError) {
            expect(event.result).toMatchObject({ error: expect.stringContaining('absent.txt') })
          } else {
            expect(event.result).toMatchObject({ content: sourceText, truncated: false })
          }
        }
        if (event.type === 'run.end') settle(event)
      })
      let runId: string | undefined
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await collect()
        checkpoint('before')
        const started = await sendMessage({ conversationId: conversation.id, content: run.marker })
        expect(started.runIds).toHaveLength(1)
        runId = started.runIds[0]
        const end = await Promise.race([terminal, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Offline comparison did not settle within 20 seconds')), 20_000)
        })])
        run.terminal = { status: end.status, error: end.error ?? null }
        expect(end.status, end.error).toBe('complete')
        expect(run.requests).toHaveLength(readTurns + 1)
        expect(run.toolResults).toHaveLength(readTurns)
        expect(run.toolResults.filter(result => result.isError).map(result => result.callId))
          .toEqual(errorTurn === null ? [] : [`read-${String(errorTurn).padStart(2, '0')}`])
        expect(run.attempts.map(attempt => attempt.bytes)).toEqual(run.requests.map(request => request.bytes))
        expect(run.attempts.every(attempt => attempt.attempt === 1 && attempt.status === 'completed')).toBe(true)
        expect(run.requests[0].logicalMessages).toBe(2)
        expect(run.requests.at(-1)!.retainedToolIds.at(-1)).toBe('read-16')
        checkpoint('terminal')
        await collect()
        checkpoint('after-optional-gc')
      } finally {
        if (deadline) clearTimeout(deadline)
        if (runId && !run.terminal) await abortRun(runId)
        unsubscribe()
      }
      return run
    }
    for (let repetition = 0; repetition < repetitions; repetition++) {
      for (const enabled of repetition % 2 === 0 ? [false, true] : [true, false]) {
        await execute(enabled, null, repetition)
      }
    }
    for (const enabled of [false, true]) await execute(enabled, 2, 0)
    for (const errorTurn of [null, 2]) {
      const disabled = runs.filter(run => !run.enabled && run.errorTurn === errorTurn)
      const enabled = runs.filter(run => run.enabled && run.errorTurn === errorTurn)
      for (const run of disabled) expect(run.requests.at(-1)!.logicalMessages).toBe(2 + 2 * readTurns)
      for (const run of enabled) {
        expect(run.requests.at(-1)!.logicalMessages).toBeLessThan(2 + 2 * readTurns)
        expect(run.requests.at(-1)!.bytes).toBeLessThan(disabled[0].requests.at(-1)!.bytes)
      }
    }
  } finally {
    sqlite?.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  }

  mkdirSync(output!, { recursive: true })
  writeFileSync(path.join(output!, 'context-budget-comparison.json'), JSON.stringify({
    schemaVersion: 1, scope: 'offline-scripted-Custom-context-comparison',
    node: process.version, platform: process.platform, architecture: process.arch,
    modelRequests: 0, networkRequests: 0, fakeResponses,
    gcExposed: typeof globalThis.gc === 'function', readTurns, sourceBytes, repetitions,
    errorScenario: 'Separate pair: read-02 requests an absent file; other reads return the same synthetic file.',
    memoryScope: 'Sampled process memory only; shared EventBus and SQLite activity remain. No retained-heap attribution or browser measurement.',
    runs: runs.map(run => ({ ...run,
      peakSampled: Object.fromEntries((['rss', 'heapUsed', 'external', 'arrayBuffers'] as const)
        .map(key => [key, Math.max(...run.requests.map(request => request.memory[key]),
          ...run.checkpoints.map(checkpoint => checkpoint.memory[key]))])),
    })),
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}, 60_000)
