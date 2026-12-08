import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { StreamEvent } from '@/shared/types'
import type { IsolatedChangesetView } from '@/shared/isolated-workspace'

const image = process.env.AGENTHUB_TEST_ISOLATED_WORKER_IMAGE
const fetchMock = vi.fn<typeof fetch>()
type ScriptedTool = { name: string; args: unknown }

function response(index: number, tool?: ScriptedTool): Response {
  const delta = tool
    ? { tool_calls: [{ index: 0, id: `isolated-call-${index}`, type: 'function',
      function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
    : { content: 'The staged edits are ready for review.' }
  const chunk = {
    id: `isolated-fixture-${index}`, object: 'chat.completion.chunk', created: 1, model: 'isolated-fixture',
    choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }],
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function candidateChecks(events: StreamEvent[]) {
  return events.flatMap(event => event.type === 'message.added' ? event.message.parts : [])
    .find(part => part.type === 'file_delivery_checks')?.checks
}

describe.skipIf(!image)('isolated workspace through the conversation and review entry points', () => {
  let scratch: string
  let client: typeof import('@/db/client')
  let conversations: typeof import('./conversation-service')
  let agents: typeof import('./agent-service')
  let eventBus: typeof import('./event-bus').eventBus
  let requests: typeof import('@/app/api/conversations/[id]/messages/route')
  let reviews: typeof import('@/app/api/conversations/[id]/isolated-workspace/route')
  const comparisonMetrics: Record<string, unknown> = {}

  beforeAll(async () => {
    const parent = path.join(process.cwd(), '.agenthub-data', 'isolated-integration')
    mkdirSync(parent, { recursive: true })
    scratch = mkdtempSync(path.join(parent, 'run-'))
    vi.stubEnv('AGENTHUB_DATA_DIR', path.join(scratch, 'app'))
    vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', image)
    ;[client, conversations, agents, { eventBus }, requests, reviews] = await Promise.all([
      import('@/db/client'), import('./conversation-service'), import('./agent-service'), import('./event-bus'),
      import('@/app/api/conversations/[id]/messages/route'),
      import('@/app/api/conversations/[id]/isolated-workspace/route'),
    ])
  })

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => vi.unstubAllGlobals())

  afterAll(() => {
    client?.sqlite.close()
    delete (globalThis as { sqlite?: unknown }).sqlite
    vi.unstubAllEnvs()
    if (scratch) rmSync(scratch, { recursive: true, force: true })
    const output = process.env.AGENTHUB_ISOLATED_COMPARISON_OUT
    if (output && Object.keys(comparisonMetrics).length === 3) {
      mkdirSync(path.dirname(output), { recursive: true })
      writeFileSync(output, JSON.stringify({
        scope: 'scripted-provider-isolated-parity', modelRequests: 0, workerImageId: image,
        wallTimeMeaning: 'Local diagnostic only. Scripted replies do not measure model performance.',
        profiles: comparisonMetrics,
      }, null, 2) + '\n', { flag: 'wx' })
    }
  })

  async function createProject() {
    const source = mkdtempSync(path.join(scratch, 'project-'))
    writeFileSync(path.join(source, 'shared.txt'), 'original content\n')
    writeFileSync(path.join(source, '.env.local'), 'synthetic-private-marker\n')
    const agent = await agents.createCustomAgent({
      name: 'Isolated workspace fixture', avatar: '🔬', description: 'Scripted provider',
      capabilities: [], systemPrompt: 'Finish the supplied task.', modelProvider: 'openai',
      modelId: 'isolated-fixture', toolNames: ['bash', 'fs_read', 'fs_list', 'fs_write'],
      skillIds: [], apiKey: 'test-key-not-a-credential',
    })
    const conversation = await conversations.createConversation({ mode: 'single', agentIds: [agent.id], boundPath: source })
    const ctx = { params: Promise.resolve({ id: conversation.id }) }
    return { source, conversation, ctx }
  }

  function post(url: string, content: object): NextRequest {
    return new NextRequest(url, {
      method: 'POST',
      headers: { origin: new URL(url).origin, 'content-type': 'application/json' },
      body: JSON.stringify(content),
    })
  }

  it('shares staged writes, denies a stray tool and publishes only the approved diff', async () => {
    const { source, conversation, ctx } = await createProject()
    const calls = [
      { name: 'bash', args: { command: "test ! -e .env.local && printf 'from bash\\n' > shared.txt" } },
      { name: 'fs_read', args: { path: 'shared.txt' } },
      { name: 'fs_write', args: { path: 'added.txt', content: 'from fs_write\n' } },
      { name: 'bash', args: { command: 'cat added.txt' } },
      { name: 'deploy_workspace', args: { path: '.' } },
    ]
    calls.forEach((call, index) => fetchMock.mockResolvedValueOnce(response(index, call)))
    fetchMock.mockResolvedValueOnce(response(calls.length))
    fetchMock.mockRejectedValue(new Error('Unexpected request after the scripted responses'))

    const events: StreamEvent[] = []
    let resolveEnded!: (event: Extract<StreamEvent, { type: 'run.end' }>) => void
    const ended = new Promise<Extract<StreamEvent, { type: 'run.end' }>>((resolve) => { resolveEnded = resolve })
    const unsubscribe = eventBus.subscribe(({ event }) => {
      if (event.conversationId !== conversation.id) return
      events.push(event)
      if (event.type === 'run.end') resolveEnded(event)
    })
    try {
      const messageUrl = `http://localhost/api/conversations/${conversation.id}/messages`
      const admitted = await requests.POST(post(messageUrl, { content: 'Update shared.txt.', isolatedWorkspace: true }), ctx)
      expect(admitted.status, await admitted.clone().text()).toBe(202)
      const { runIds } = await admitted.json() as { runIds: string[] }
      const ending = await ended
      expect(ending.status, ending.error).toBe('complete')
      expect(ending.runId).toBe(runIds[0])
      expect(events.some((event) => event.type === 'tool.call' && event.toolName === 'deploy_workspace')).toBe(false)
      const results = events.filter((event) => event.type === 'tool.result')
      expect(results).toHaveLength(calls.length)
      expect(results[1].result).toMatchObject({ content: 'from bash\n' })
      expect(results[3].result).toMatchObject({ stdout: 'from fs_write\n', exitCode: 0 })
      expect(results[4].result).toMatchObject({ kind: 'policy_denied' })
      expect(readFileSync(path.join(source, 'shared.txt'), 'utf8')).toBe('original content\n')
      expect(() => readFileSync(path.join(source, 'added.txt'))).toThrow()

      const reviewUrl = `http://localhost/api/conversations/${conversation.id}/isolated-workspace`
      const retained = await reviews.GET(new NextRequest(`${reviewUrl}?reviewId=${ending.runId}`), ctx)
      expect(retained.status, await retained.clone().text()).toBe(200)
      const { review } = await retained.json() as { review: IsolatedChangesetView }
      expect(review.status).toBe('pending')
      expect(review.changes.map(({ path: file }) => file).sort()).toEqual(['added.txt', 'shared.txt'])
      expect(candidateChecks(events)).toMatchObject([{
        path: 'shared.txt', status: 'pass', sha256: review.changes.find(change => change.path === 'shared.txt')?.newSha256,
        evidence: { change: 'changed', write: 'verified' },
      }])
      const storedArtifacts = () => client.db.select().from(client.schema.artifacts)
        .where(eq(client.schema.artifacts.conversationId, conversation.id)).all()
      expect(storedArtifacts()).toEqual([])

      const approval = { reviewId: ending.runId, digest: review.digest, action: 'apply' }
      const applied = await reviews.POST(post(reviewUrl, approval), ctx)
      expect(applied.status, await applied.clone().text()).toBe(200)
      expect(readFileSync(path.join(source, 'shared.txt'), 'utf8')).toBe('from bash\n')
      expect(readFileSync(path.join(source, 'added.txt'), 'utf8')).toBe('from fs_write\n')
      expect(readFileSync(path.join(source, '.env.local'), 'utf8')).toBe('synthetic-private-marker\n')
      expect(storedArtifacts()).toHaveLength(1)
      expect((await reviews.POST(post(reviewUrl, approval), ctx)).status).toBe(200)
      expect(storedArtifacts()).toHaveLength(1)
    } finally {
      unsubscribe()
    }
  }, 30_000)

  async function runComparison(profile: 'full' | 'bash-only', calls: ScriptedTool[]) {
    const { source, conversation, ctx } = await createProject()
    const baseUrl = `http://localhost/api/conversations/${conversation.id}`
    const reviewUrl = `${baseUrl}/isolated-workspace`
    const events: StreamEvent[] = []
    let resolveEnded!: (event: Extract<StreamEvent, { type: 'run.end' }>) => void
    const ended = new Promise<Extract<StreamEvent, { type: 'run.end' }>>((resolve) => { resolveEnded = resolve })
    const unsubscribe = eventBus.subscribe(({ event }) => {
      if (event.conversationId !== conversation.id) return
      events.push(event)
      if (event.type === 'run.end') resolveEnded(event)
    })

    fetchMock.mockReset()
    calls.forEach((call, index) => fetchMock.mockResolvedValueOnce(response(index, call)))
    fetchMock.mockResolvedValueOnce(response(calls.length))
    fetchMock.mockRejectedValue(new Error('Unexpected request after the scripted comparison'))
    const message = { content: '请更新 shared.txt 和 added.txt。', isolatedWorkspace: true as const }
    const started = performance.now()
    let runId: string
    let elapsedMs: number
    try {
      if (profile === 'bash-only') {
        const submitted = await conversations.sendMessage({ conversationId: conversation.id, ...message }, { isolatedToolProfile: profile })
        expect(submitted.runIds).toHaveLength(1)
        runId = submitted.runIds[0]
      } else {
        const submitted = await requests.POST(post(`${baseUrl}/messages`, { ...message, isolatedToolProfile: 'bash-only' }), ctx)
        expect(submitted.status, await submitted.clone().text()).toBe(202)
        const { runIds } = await submitted.json() as { runIds: string[] }
        expect(runIds).toHaveLength(1)
        runId = runIds[0]
      }
      const terminal = await ended
      elapsedMs = Math.round(performance.now() - started)
      expect(terminal.runId).toBe(runId)
      expect(terminal.status, terminal.error).toBe('complete')
    } finally {
      unsubscribe()
    }

    const expectedTools = profile === 'full' ? ['bash', 'fs_list', 'fs_read', 'fs_write'] : ['bash']
    const requestBodies = fetchMock.mock.calls.map(([, init]) => {
      if (typeof init?.body !== 'string') throw new Error('Comparison did not observe a serialized provider request')
      return init.body
    })
    expect(requestBodies).toHaveLength(calls.length + 1)
    const advertised = requestBodies.map((body) => {
      const request = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] }
      expect(request.model).toBe('isolated-fixture')
      return request.tools.map(({ function: { name } }) => name).sort()
    })
    expect(advertised).toEqual(requestBodies.map(() => expectedTools))

    const executableTools = events.flatMap((event) => event.type === 'tool.call' ? [event.toolName] : [])
    const results = events.filter((event) => event.type === 'tool.result')
    expect(results).toHaveLength(calls.length)
    const truncated = results.reduce((counts, { result }) => {
      if (!result || typeof result !== 'object') return counts
      const flags = result as Record<string, unknown>
      for (const flag of ['truncated', 'stdoutTruncated', 'stderrTruncated'] as const) {
        if (flags[flag] === true) counts[flag]++
      }
      return counts
    }, { truncated: 0, stdoutTruncated: 0, stderrTruncated: 0 })

    const readReview = async (file?: string) => {
      const query = new URLSearchParams({ reviewId: runId, ...(file ? { path: file } : {}) })
      const retained = await reviews.GET(new NextRequest(`${reviewUrl}?${query}`), ctx)
      expect(retained.status, await retained.clone().text()).toBe(200)
      return (await retained.json() as { review: IsolatedChangesetView }).review
    }
    const retained = await readReview()
    expect(retained.status).toBe('pending')
    const changes = await Promise.all(retained.changes.map(async (file) => {
      const detail = await readReview(file.path)
      expect(detail.digest).toBe(retained.digest)
      return detail.changes.find((change) => change.path === file.path)
    }))
    const decide = async (action: 'apply' | 'reject') => {
      const decision = await reviews.POST(post(reviewUrl, { reviewId: runId, digest: retained.digest, action }), ctx)
      expect(decision.status, await decision.clone().text()).toBe(200)
      return (await decision.json() as { review: IsolatedChangesetView }).review.status
    }
    const sourceBytes = () => Object.fromEntries(readdirSync(source).map((name) => [name, readFileSync(path.join(source, name))]))
    const before = { 'shared.txt': Buffer.from('original content\n'), '.env.local': Buffer.from('synthetic-private-marker\n') }
    expect(sourceBytes()).toEqual(before)
    const artifacts = () => client.db.select().from(client.schema.artifacts)
      .where(eq(client.schema.artifacts.conversationId, conversation.id)).all()
    expect(artifacts()).toEqual([])
    const checks = candidateChecks(events)
    expect(checks).toHaveLength(2)
    const metrics = {
      advertisedTools: advertised[0], scriptedProviderRequests: requestBodies.length,
      serializedRequestBytes: requestBodies.reduce((sum, body) => sum + Buffer.byteLength(body), 0),
      executableToolCalls: executableTools.length, toolResults: results.length,
      errorToolResults: results.filter(({ isError }) => isError).length,
      candidateStatuses: Object.fromEntries(checks!.map(({ path, status }) => [path, status])),
      truncationCounts: truncated, elapsedMs,
    }
    return { changes, results, executableTools, decide, sourceBytes, before, metrics, artifacts }
  }

  it('produces the same frozen changes and applied source bytes in both tool profiles', async () => {
    const sharedText = 'matched update\n'
    const addedText = 'matched addition\n'
    const full = await runComparison('full', [
      { name: 'fs_list', args: { path: '' } },
      { name: 'fs_read', args: { path: 'shared.txt' } },
      { name: 'fs_write', args: { path: 'shared.txt', content: sharedText } },
      { name: 'fs_write', args: { path: 'added.txt', content: addedText } },
    ])
    const bash = await runComparison('bash-only', [
      { name: 'bash', args: { command: 'ls -1' } },
      { name: 'bash', args: { command: 'cat shared.txt' } },
      { name: 'bash', args: { command: "printf 'matched update\\n' > shared.txt" } },
      { name: 'bash', args: { command: "printf 'matched addition\\n' > added.txt" } },
    ])
    expect(full.results[1].result).toMatchObject({ content: 'original content\n' })
    expect(bash.results[1].result).toMatchObject({ stdout: 'original content\n', exitCode: 0 })
    const expected = { 'shared.txt': Buffer.from(sharedText), 'added.txt': Buffer.from(addedText),
      '.env.local': Buffer.from('synthetic-private-marker\n') }
    expect(bash.changes).toEqual(full.changes)
    expect(full.changes).toMatchObject([
      { path: 'added.txt', kind: 'added', oldText: null, newText: addedText },
      { path: 'shared.txt', kind: 'modified', oldText: 'original content\n', newText: sharedText },
    ])
    for (const run of [full, bash]) {
      expect(run.metrics.errorToolResults).toBe(0)
      expect(run.metrics.executableToolCalls).toBe(4)
      expect(run.metrics.candidateStatuses).toEqual({ 'shared.txt': 'pass', 'added.txt': 'pass' })
      expect(await run.decide('apply')).toBe('applied')
      expect(run.sourceBytes()).toEqual(expected)
      expect(run.artifacts()).toHaveLength(1)
    }
    comparisonMetrics.full = { ...full.metrics, reviewOutcome: 'applied', exactSourceBytesVerified: true }
    comparisonMetrics.bashOnly = { ...bash.metrics, reviewOutcome: 'applied', exactSourceBytesVerified: true }
  }, 45_000)

  it('denies unadvertised file tools before executable events and can reject the Bash changes', async () => {
    const run = await runComparison('bash-only', [
      { name: 'fs_read', args: { path: 'shared.txt' } },
      { name: 'fs_write', args: { path: 'denied.txt', content: 'must not be staged\n' } },
      { name: 'bash', args: { command: "printf 'staged only\\n' > shared.txt" } },
    ])
    expect(run.executableTools).toEqual(['bash'])
    expect(run.results.slice(0, 2)).toMatchObject([
      { isError: true, result: { kind: 'policy_denied', toolName: 'fs_read' } },
      { isError: true, result: { kind: 'policy_denied', toolName: 'fs_write' } },
    ])
    expect(run.changes).toMatchObject([{ path: 'shared.txt', oldText: 'original content\n', newText: 'staged only\n' }])
    expect(run.metrics.candidateStatuses).toEqual({ 'shared.txt': 'pass', 'added.txt': 'fail' })
    expect(await run.decide('reject')).toBe('rejected')
    expect(run.sourceBytes()).toEqual(run.before)
    expect(run.artifacts()).toEqual([])
    comparisonMetrics.denialAndRejection = { ...run.metrics, reviewOutcome: 'rejected', sourceUnchanged: true }
  }, 30_000)
})
