import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions'
import { expect, it, vi } from 'vitest'

import { CustomAgentTerminationError } from '@/server/adapters/custom-agent-limits'
import { createCustomContextBudget, trimCustomRunContext } from '@/server/adapters/custom-context-budget'

const receiptDirectory = process.env.AGENTHUB_CONTEXT_MEMORY_OUT
const model = 'gpt-4'
const modelEndpoint = 'https://api.openai.com/v1/chat/completions'
const caseId = 'MIXED-LOG-31'
const successfulIds = ['primary', 'secondary'] as const
const answers = {
  primary: { ticket: 'MIXED-REPORT-541', source: 'primary' },
  secondary: { ticket: 'MIXED-REPORT-973', source: 'secondary' },
}
const evidence = successfulIds.map(id => {
  const marker = `${caseId}::${id.toUpperCase()}_RECORD`
  const source = `${`${id} stream background\n`.repeat(1600)}${marker}\n${JSON.stringify(answers[id])}\n`
  return { id, marker, source, offsetBytes: Buffer.from(source).indexOf(marker) }
})
const failureDiagnostic = 'fixture dependency unavailable'
const batchIds = [...successfulIds, 'failure'] as const
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

type NativeBashResult = {
  exitCode: number | null
  status: string
  isError: boolean
  output?: string
  stdout?: string
  stderr?: string
  outputArchive?: {
    archiveId: string
    status: string
    streams: { stdout: { bytes: number; sha256: string; complete: boolean } }
  }
  contextCompacted?: boolean
}
type ScriptedCall = { id: string; name: string; args: object }
type RequestBody = { model: string; messages: ChatCompletionMessageParam[]; tools: ChatCompletionTool[] }
type ArchiveSearch = { matches: { offsetBytes: number }[] }
type ArchiveRead = { content: string; offsetBytes: number }

function response(calls: ScriptedCall[], final?: object) {
  const delta = final ? { content: JSON.stringify(final) } : { tool_calls: calls.map((call, index) => ({
    index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
  })) }
  const chunk = { id: 'offline-mixed-bash', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: final ? 'stop' : 'tool_calls' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } })
}

function fixtureCommand(workspace: string, id: string, source: string) {
  const file = `emit-${id}.cjs`
  writeFileSync(path.join(workspace, file), source)
  const quote = (text: string) => process.platform === 'win32'
    ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`
  return `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(file)}`
}

it('recovers late archived success records while retaining a failure from the same over-budget tool exchange', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'agenthub-mixed-context-budget-'))
  let sqlite: typeof import('@/db/client').sqlite | undefined
  vi.stubEnv('AGENTHUB_DATA_DIR', directory)
  if (process.platform !== 'win32') vi.stubEnv('SHELL', '/bin/sh')
  for (const name of Object.keys(process.env)) {
    if (/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|PROXY|NODE_OPTIONS/i.test(name)) vi.stubEnv(name, undefined)
  }

  try {
    const [client, { createCustomAgent }, { createConversation }, { getWorkspaceForConversation }, { CustomAgentAdapter }] =
      await Promise.all([import('@/db/client'), import('@/server/agent-service'), import('@/server/conversation-service'),
        import('@/server/fs-service'), import('@/server/adapters/custom-agent-adapter')])
    sqlite = client.sqlite
    const agent = await createCustomAgent({ name: 'Mixed local output fixture', avatar: 'M',
      description: 'Synthetic scripted context budget case', capabilities: [], systemPrompt: 'Use fixture evidence.',
      modelProvider: 'openai', modelId: model, toolNames: ['bash'], skillIds: [], apiKey: null })

    const run = async (contextBudgetEnabled: boolean, bashOutputArchiveEnabled: boolean) => {
      const conversation = await createConversation({ mode: 'single', agentIds: [agent.id] })
      const workspace = await getWorkspaceForConversation(conversation.id)
      if (!workspace) throw new Error('Missing local mixed-output fixture workspace')
      const workspacePath = workspace.rootPath
      const batch: ScriptedCall[] = [
        ...evidence.map(({ id, source }) => ({ id, name: 'bash', args: {
          command: fixtureCommand(workspacePath, id, `process.stdout.write(${JSON.stringify(source)});`),
        } })),
        { id: 'failure', name: 'bash', args: { command: fixtureCommand(workspacePath, 'failure',
          `process.stderr.write(${JSON.stringify(failureDiagnostic)}); process.exitCode = 23;`) } },
      ]
      const admittedCalls = new Map(batch.map(call => [call.id, call]))
      const executed: string[] = []
      const observations = new Map<string, { value: unknown; isError: boolean }>()
      const requests: { bytes: number; estimatedTokens: number; estimatedLimit: number;
        resultIds: string[]; compactedIds: string[] }[] = []
      let wouldFitWholeExchange: boolean | null = null
      let terminal = 'complete'
      let finalText = ''

      vi.stubGlobal('fetch', async (target: string | URL | Request, init?: RequestInit) => {
        expect(String(target)).toBe(modelEndpoint)
        if (typeof init?.body !== 'string') throw new Error('Fixture requires a real SDK serialized request')
        const request = JSON.parse(init.body) as RequestBody
        expect(request.model).toBe(model)
        const results = new Map(request.messages.flatMap(message => message.role === 'tool'
          ? [[message.tool_call_id, JSON.parse(String(message.content)) as NativeBashResult] as const] : []))
        for (let index = 0; index < request.messages.length; index++) {
          const message = request.messages[index]
          expect(message.role).not.toBe('tool')
          if (message.role !== 'assistant' || !message.tool_calls) continue
          for (const call of message.tool_calls) {
            expect(request.messages[++index]).toMatchObject({ role: 'tool', tool_call_id: call.id })
          }
        }
        const budget = createCustomContextBudget('openai', model, request.tools)
        const sample = trimCustomRunContext(request.messages, request.messages.length, [], budget)
        requests.push({ bytes: Buffer.byteLength(init.body, 'utf8'), estimatedTokens: sample.estimatedInputTokens,
          estimatedLimit: budget.maxInputTokens, resultIds: [...results.keys()],
          compactedIds: [...results.entries()].filter(([, result]) => result.contextCompacted).map(([id]) => id) })
        if (requests.length === 1) return response(batch)
        if (requests.length === 2 && !contextBudgetEnabled) {
          // The full mixed batch is the only exchange, and old T02 protected it as a unit.
          wouldFitWholeExchange = trimCustomRunContext(request.messages, 2,
            [{ messageCount: request.messages.length - 2, hadError: true }], budget).fits
        }
        expect(requests.length).toBeLessThanOrEqual(4)
        expect([...results.keys()].slice(0, batchIds.length)).toEqual(batchIds)
        for (const id of successfulIds) {
          const original = observations.get(id)?.value as NativeBashResult
          const value = results.get(id)
          expect(value?.outputArchive).toEqual(original.outputArchive)
          if (contextBudgetEnabled) {
            expect(value).toMatchObject({ contextCompacted: true, exitCode: 0, status: 'completed', isError: false })
            expect(value).not.toHaveProperty('stdout')
            expect(value).not.toHaveProperty('stderr')
            expect(value).not.toHaveProperty('output')
          } else expect(value).toEqual(original)
        }
        const failure = results.get('failure')
        expect(failure).toEqual(observations.get('failure')?.value)
        if (requests.length === 4) {
          const recovered = successfulIds.map(id => {
            const read = results.get(`archive-read-${id}`) as ArchiveRead | undefined
            const record = read?.content.split('\n')[1]
            if (!record) throw new Error('The scripted model did not receive the target record')
            return { id, record: JSON.parse(record) as unknown, offsetBytes: read.offsetBytes }
          })
          return response([], { recovered, failureExitCode: failure?.exitCode })
        }
        const calls: ScriptedCall[] = evidence.map(({ id, marker }) => {
          const archiveId = results.get(id)?.outputArchive?.archiveId
          if (!archiveId) throw new Error('The scripted model did not receive an archive reference')
          const scope = { archiveId, stream: 'stdout' }
          if (requests.length === 2) return { id: `archive-search-${id}`, name: 'read_bash_output',
            args: { ...scope, action: 'search', query: marker, limit: 1 } }
          const search = results.get(`archive-search-${id}`) as ArchiveSearch | undefined
          const offsetBytes = search?.matches[0]?.offsetBytes
          if (offsetBytes === undefined) throw new Error('The scripted model did not receive the target offset')
          return { id: `archive-read-${id}`, name: 'read_bash_output',
            args: { ...scope, action: 'read', offsetBytes, maxBytes: 512 } }
        })
        for (const call of calls) admittedCalls.set(call.id, call)
        return response(calls)
      })

      const adapter = new CustomAgentAdapter({ maxTurns: 4, maxRetries: 0, contextBudgetEnabled, bashOutputArchiveEnabled,
        artifactPagingEnabled: false,
        toolPolicy: { beforeTool(context, signal) {
          signal.throwIfAborted()
          const admitted = admittedCalls.get(context.callId)
          if (!admitted || executed.includes(context.callId)) throw new Error('Unexpected mixed-output fixture tool call')
          expect(context.toolName).toBe(admitted.name)
          expect(context.args).toEqual(admitted.args)
          executed.push(context.callId)
        } },
      })
      try {
        for await (const event of adapter.stream({ agentId: agent.id, conversationId: conversation.id,
          workspacePath, runId: `offline-${conversation.id}`,
          prompt: `Find records at ${evidence.map(item => item.marker).join(' and ')} and report the process failure.`,
          systemPrompt: 'Use the exact synthetic tool batch and only the stored evidence.', apiKey: 'offline-placeholder',
          apiBaseUrl: null, modelId: model, toolNames: ['bash'], customConfig: { modelProvider: 'openai' },
        }, AbortSignal.timeout(8000))) {
          if (event.type === 'tool.result') observations.set(event.callId, { value: event.result, isError: event.isError })
          else if (event.type === 'part.delta' && event.delta.type === 'text.append') finalText += event.delta.text
        }
      } catch (error) {
        if (!(error instanceof CustomAgentTerminationError)) throw error
        terminal = error.code
      } finally {
        vi.unstubAllGlobals()
      }

      for (const { id, marker, source, offsetBytes } of evidence) {
        const observed = observations.get(id)
        expect(observed).toMatchObject({ isError: false,
          value: { exitCode: 0, status: 'completed', stdoutTruncated: true } })
        const value = observed?.value as NativeBashResult
        expect(value).not.toHaveProperty('contextCompacted')
        expect(value.output).not.toContain(marker)
        if (bashOutputArchiveEnabled) expect(value.outputArchive).toMatchObject({ status: 'complete',
          streams: { stdout: { bytes: Buffer.byteLength(source), sha256: hash(source), complete: true } } })
        else expect(value).not.toHaveProperty('outputArchive')
        if (terminal === 'complete') {
          expect(observations.get(`archive-search-${id}`)).toMatchObject({ isError: false,
            value: { archiveId: value.outputArchive?.archiveId, matches: [{ offsetBytes }] } })
          expect(observations.get(`archive-read-${id}`)).toMatchObject({ isError: false,
            value: { archiveId: value.outputArchive?.archiveId, offsetBytes,
              content: Buffer.from(source).subarray(offsetBytes, offsetBytes + 512).toString('utf8') } })
        }
      }
      expect(observations.get('failure')).toMatchObject({ isError: true, value: { exitCode: 23, status: 'failed',
        stderr: failureDiagnostic, failure: { kind: 'nonzero_exit' } } })
      expect(observations.get('failure')?.value).not.toHaveProperty('contextCompacted')
      return { contextBudgetEnabled, bashOutputArchiveEnabled, executed, requests, terminal, wouldFitWholeExchange,
        final: finalText ? JSON.parse(finalText) as unknown : null }
    }

    const full = await run(false, true)
    const compacted = await run(true, true)
    const unavailable = await run(true, false)
    const expected = { recovered: evidence.map(({ id, offsetBytes }) => ({ id, record: answers[id], offsetBytes })),
      failureExitCode: 23 }
    expect(full).toMatchObject({ terminal: 'complete', final: expected, wouldFitWholeExchange: false })
    expect(full.requests[1].estimatedTokens).toBeGreaterThan(full.requests[1].estimatedLimit)
    expect(unavailable).toMatchObject({ terminal: 'context_budget_exhausted', executed: batchIds, final: null })
    expect(unavailable.requests).toHaveLength(1)
    expect(compacted).toMatchObject({ terminal: 'complete', final: expected,
      executed: [...batchIds, ...successfulIds.map(id => `archive-search-${id}`),
        ...successfulIds.map(id => `archive-read-${id}`)] })
    expect(compacted.requests).toHaveLength(4)
    expect(compacted.requests[1].compactedIds).toEqual(['primary', 'secondary'])
    expect(compacted.requests[1].bytes).toBeLessThan(full.requests[1].bytes)
    expect(compacted.requests.every(request => request.estimatedTokens <= request.estimatedLimit)).toBe(true)

    if (receiptDirectory) {
      mkdirSync(receiptDirectory, { recursive: true, mode: 0o700 })
      writeFileSync(path.join(receiptDirectory, 'mixed-bash-context-budget.json'), JSON.stringify({
        schemaVersion: 1, description: 'Scripted model with native Bash and archive reads', model, modelRequests: 0,
        networkRequests: 0, evidence: evidence.map(({ id, source, offsetBytes }) => ({
          id, sourceBytes: Buffer.byteLength(source), offsetBytes, sha256: hash(source),
        })), runs: [full, compacted, unavailable],
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    }
  } finally {
    sqlite?.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
