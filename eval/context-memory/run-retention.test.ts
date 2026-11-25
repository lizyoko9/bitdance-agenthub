import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { it, expect, vi } from 'vitest'

import { estimateTokens } from '@/shared/model-registry'
import type { StreamEvent } from '@/shared/types'

const output = process.env.AGENTHUB_CONTEXT_MEMORY_OUT
const readTurns = 16
const repetitions = 3

type RequestSample = {
  bytes: number
  approxTokens: number
  messages: number
  returnedToolBytes: number
  memory: NodeJS.MemoryUsage
}

type FixtureRun = {
  id: string
  mode: 'read' | 'approve' | 'reject' | 'abort'
  expectedToolCalls: number
  requests: RequestSample[]
  toolResults: { bytes: number; isError: boolean }[]
  observations: { turn: number; bytes: number; status: string }[]
}

function scriptedReply(request: number, tool?: { name: string; args: object }) {
  const delta = tool ? { tool_calls: [{
    index: 0, id: `tool-${request}`, type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.args) },
  }] } : { content: 'Offline probe completed.' }
  const chunk = {
    id: `offline-${request}`, object: 'chat.completion.chunk', model: 'offline-memory-probe', created: 1,
    choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }],
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

it.skipIf(!output)('measures production Custom runs using only locally scripted responses', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'agenthub-memory-probe-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', directory)
  const fixtures = new Map<string, FixtureRun>()
  const scenarios: { name: string; runs: FixtureRun[]; checkpoints: Record<string, unknown>[] }[] = []
  const start = performance.now()
  let checkpoints: Record<string, unknown>[] = []

  const sample = (phase: string) => checkpoints.push({
    phase, elapsedMs: Math.round(performance.now() - start), ...process.memoryUsage(),
  })
  const collect = async () => {
    await new Promise<void>(resolve => setImmediate(resolve))
    globalThis.gc?.()
    await new Promise<void>(resolve => setImmediate(resolve))
  }

  vi.stubGlobal('fetch', async (target: string | URL | Request, init?: RequestInit) => {
    expect(String(target)).toBe('https://api.openai.com/v1/chat/completions')
    expect(typeof init?.body).toBe('string')
    const body = init?.body as string
    const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] }
    const marker = messages.findLast(message => message.role === 'user')?.content
    const run = marker && fixtures.get(marker)
    if (!run) throw new Error('Unexpected fixture request')
    run.requests.push({
      bytes: Buffer.byteLength(body), approxTokens: estimateTokens(body), messages: messages.length,
      returnedToolBytes: messages.filter(message => message.role === 'tool')
        .reduce((sum, message) => sum + Buffer.byteLength(message.content), 0),
      memory: process.memoryUsage(),
    })
    const request = run.requests.length
    if (request > run.expectedToolCalls + 1) throw new Error('Unexpected extra fixture request')
    if (request > run.expectedToolCalls) return scriptedReply(request)
    return run.mode === 'read'
      ? scriptedReply(request, { name: 'fs_read', args: { path: 'input.txt' } })
      : scriptedReply(request, { name: 'fs_write', args: { path: 'approved.txt', content: 'x'.repeat(96_000) } })
  })

  try {
    const [
      { sqlite }, { createCustomAgent }, { createConversation, sendMessage, abortRun }, { eventBus },
      { CustomAgentAdapter }, { agentRegistry }, { getWorkspaceForConversation }, { pendingWrites },
    ] = await Promise.all([
      import('@/db/client'), import('@/server/agent-service'), import('@/server/conversation-service'),
      import('@/server/event-bus'), import('@/server/adapters/custom-agent-adapter'), import('@/server/adapters/registry'),
      import('@/server/fs-service'), import('@/server/pending-writes'),
    ])
    const byRunId = new Map<string, FixtureRun>()
    let sequence = 0
    agentRegistry.register(new CustomAgentAdapter({
      maxTurns: readTurns + 1, maxRetries: 0, contextBudgetEnabled: false,
      requestPolicy: {
        beforeRequest: () => ++sequence,
        observe: observation => byRunId.get(observation.runId)?.observations.push({
          turn: observation.turn, bytes: observation.bodyBytes, status: observation.status,
        }),
      },
    }))
    try {
      const agent = await createCustomAgent({
        name: 'Offline memory probe', avatar: 'M', description: 'Scripted offline transport',
        capabilities: [], systemPrompt: 'Complete this test using the available tools.',
        modelProvider: 'openai', modelId: 'offline-memory-probe', skillIds: [],
        toolNames: ['fs_read', 'fs_write'], apiKey: 'scripted-placeholder-not-a-credential',
      })
      const createProbe = async (mode: FixtureRun['mode'], sourceBytes: number) => {
        const conversation = await createConversation({ mode: 'single', agentIds: [agent.id] })
        const workspace = await getWorkspaceForConversation(conversation.id)
        if (!workspace) throw new Error('Missing fixture workspace')
        if (mode === 'read') writeFileSync(path.join(workspace.rootPath, 'input.txt'), 'x'.repeat(sourceBytes))

        const run: FixtureRun = {
          id: `fixture-probe-${fixtures.size + 1}`, mode,
          expectedToolCalls: mode === 'read' ? readTurns : 1, requests: [], toolResults: [], observations: [],
        }
        fixtures.set(run.id, run)
        let resolveTerminal!: (event: Extract<StreamEvent, { type: 'run.end' }>) => void
        let resolveApproval!: (write: Extract<StreamEvent, { type: 'fs_write.pending' }>['pendingWrite']) => void
        const terminal = new Promise<Extract<StreamEvent, { type: 'run.end' }>>(resolve => { resolveTerminal = resolve })
        const approval = new Promise<Extract<StreamEvent, { type: 'fs_write.pending' }>['pendingWrite']>(
          resolve => { resolveApproval = resolve },
        )
        const stop = eventBus.subscribe(({ event }) => {
          if (event.conversationId !== conversation.id) return
          if (event.type === 'run.start') byRunId.set(event.runId, run)
          if (event.type === 'fs_write.pending') resolveApproval(event.pendingWrite)
          if (event.type === 'tool.result') {
            run.toolResults.push({ bytes: Buffer.byteLength(JSON.stringify(event.result)), isError: event.isError })
          }
          if (event.type === 'run.end') resolveTerminal(event)
        })
        return {
          run,
          async execute() {
            try {
              const submitted = await sendMessage({ conversationId: conversation.id, content: run.id })
              if (mode !== 'read') {
                const pending = await Promise.race([approval, terminal.then(end => {
                  throw new Error(`Run ended before approval: ${end.status} ${end.error ?? ''}`)
                })])
                sample('approval-pending')
                expect(pendingWrites.listByConversation(conversation.id)).toHaveLength(1)
                if (mode === 'abort') expect(await abortRun(submitted.runIds[0])).toBe(true)
                else if (mode === 'approve') expect(pendingWrites.approve(pending.id)).toBe(true)
                else expect(pendingWrites.reject(pending.id)).toBe(true)
              }
              const end = await terminal
              expect(end.status, end.error).toBe(mode === 'abort' ? 'aborted' : 'complete')
              expect(pendingWrites.listByConversation(conversation.id)).toEqual([])
              expect(existsSync(path.join(workspace.rootPath, 'approved.txt'))).toBe(mode === 'approve')
              expect(run.requests).toHaveLength(run.expectedToolCalls + (mode === 'abort' ? 0 : 1))
              expect(run.observations.map(item => item.bytes)).toEqual(run.requests.map(item => item.bytes))
              expect(run.toolResults).toHaveLength(run.expectedToolCalls)
              expect(run.toolResults.every(item => item.isError === (mode === 'reject' || mode === 'abort'))).toBe(true)
            } finally {
              stop()
            }
          },
        }
      }

      const executeBatch = async (mode: FixtureRun['mode'], parallel: number, sourceBytes: number) => {
        const probes = await Promise.all(Array.from({ length: parallel }, () => createProbe(mode, sourceBytes)))
        await Promise.all(probes.map(probe => probe.execute()))
        return probes.map(probe => probe.run)
      }
      await executeBatch('read', 1, 128)
      for (const { name, mode, parallel, sourceBytes } of [
        { name: 'small-read', mode: 'read', parallel: 1, sourceBytes: 128 },
        { name: 'large-read', mode: 'read', parallel: 1, sourceBytes: 48_000 },
        { name: 'concurrent-large-reads', mode: 'read', parallel: 3, sourceBytes: 48_000 },
        { name: 'approve', mode: 'approve', parallel: 1, sourceBytes: 0 },
        { name: 'reject', mode: 'reject', parallel: 1, sourceBytes: 0 },
        { name: 'abort-pending-write', mode: 'abort', parallel: 1, sourceBytes: 0 },
      ] as const) {
        const runs: FixtureRun[] = []
        checkpoints = []
        scenarios.push({ name, runs, checkpoints })
        for (let repetition = 0; repetition < repetitions; repetition++) {
          await collect()
          sample('before')
          runs.push(...await executeBatch(mode, parallel, sourceBytes))
          sample('terminal')
          await collect()
          sample('after-optional-gc')
        }
        if (mode === 'read') {
          expect(runs.every(run => run.requests.at(-1)!.messages === run.requests[0].messages + 2 * readTurns)).toBe(true)
        }
      }
    } finally {
      sqlite.close()
    }
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  }

  writeFileSync(path.join(output!, 'run-retention.json'), JSON.stringify({
    schemaVersion: 1, node: process.version, platform: process.platform, architecture: process.arch,
    gcExposed: typeof globalThis.gc === 'function', modelRequests: 0, readTurns, repetitions, scenarios,
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}, 60_000)
