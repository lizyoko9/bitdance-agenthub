import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { expect, it, vi } from 'vitest'

import type { PrepareDeliveryCorrection } from '@/server/adapters/custom-agent-adapter'
import { estimateMessageTokens } from '@/server/adapters/custom-context-budget'
import type { AdapterInput } from '@/server/adapters/types'

const output = process.env.AGENTHUB_CONTEXT_MEMORY_OUT
const limits = { requests: 6, tools: 5, outputTokens: 1024, requestBytes: 32 * 1024, totalBytes: 96 * 1024 }
const model = 'gpt-4' // Use the local 8K budget profile to force eviction with small files.
const read = (path: string) => ({ name: 'fs_read', args: { path } })
const write = (path: string, content: string) => ({ name: 'fs_write', args: { path, content } })
type Action = ReturnType<typeof read> | ReturnType<typeof write>
type Fixture = {
  id: string
  prompt: string
  expected: Record<string, Record<string, string | number | boolean> | string[]>
  actions: Action[]
  repair?: Action
  firstIssues?: string[]
  finalIssues?: string[]
}

const weekly = {
  prompt: '请更新 report.json。week 必须等于 "W49"。ready 必须等于 true。',
  expected: { 'report.json': { week: 'W49', ready: true } },
}
const correct = write('report.json', '{"week":"W49","ready":true}')
const label = '周'.repeat(160)
const pattern = '<'.repeat(180)
const fixtures: Fixture[] = [
  { ...weekly, id: 'short-control', actions: [correct] },
  { ...weekly, id: 'evicted-write', actions: [correct, read('large-a.txt'), read('large-b.txt')] },
  {
    ...weekly, id: 'missing-field', actions: [read('report.json'), write('report.json', '{"week":"W49"}')],
    firstIssues: ['missing:report.json:ready'], repair: correct,
  },
  {
    id: 'failed-read', prompt: '请更新 handoff.md。必须包含标题 "## 验证结果"。',
    expected: { 'handoff.md': ['## 验证结果'] },
    actions: [read('absent.txt'), read('handoff.md'), write('handoff.md', '## 验证结果\n已复核。')],
  },
  {
    id: 'incomplete-repair',
    prompt: '请更新 report.json 和 audit.md。report.json 中的 count 必须等于 3。audit.md 中必须包含标题 "## 检查"。',
    expected: { 'report.json': { count: 3 }, 'audit.md': ['## 检查'] },
    actions: [write('report.json', '{"count":2}'), write('audit.md', '## 检查\n已复核。')],
    repair: write('report.json', '{"count":1}'),
    firstIssues: ['wrong:report.json:count'], finalIssues: ['wrong:report.json:count'],
  },
  {
    id: 'large-requirement',
    prompt: `请更新 report.json。label 必须等于 "${label}"。pattern 必须等于 "${pattern}"。count 必须等于 3。ready 必须等于 true。`,
    expected: { 'report.json': { label, pattern, count: 3, ready: true } },
    actions: [read('report.json'), write('report.json', JSON.stringify({ label, pattern: '<', count: 3, ready: true }))],
    firstIssues: ['wrong:report.json:pattern'],
    repair: write('report.json', JSON.stringify({ label, pattern, count: 3, ready: true })),
  },
]

// Independent oracle for the exact scalar fields and literal ATX lines in these fixtures.
function grade(fixture: Fixture, workspace: string) {
  return Object.entries(fixture.expected).flatMap(([name, expected]) => {
    const text = readFileSync(path.join(workspace, name), 'utf8')
    if (Array.isArray(expected)) {
      const lines = text.split(/\r?\n/u)
      return expected.filter(line => !lines.includes(line)).map(line => `missing:${name}:${line}`)
    }
    const actual = JSON.parse(text) as Record<string, unknown>
    return Object.entries(expected).flatMap(([field, value]) => actual[field] === value ? [] :
      [`${Object.hasOwn(actual, field) ? 'wrong' : 'missing'}:${name}:${field}`])
  })
}

function scriptedResponse(turn: number, action: Action | 'stop') {
  const delta = action === 'stop' ? { content: '文件已更新。' } : {
    tool_calls: [{ index: 0, id: `call-${turn}`, type: 'function',
      function: { name: action.name, arguments: JSON.stringify(action.args) } }],
  }
  const chunk = { id: `fixture-${turn}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: action === 'stop' ? 'stop' : 'tool_calls' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

it('pairs actual Custom file runs with identical tool batches and correction, changing only request-local progress', async () => {
  const parent = path.resolve('.agenthub-data')
  mkdirSync(parent, { recursive: true })
  const scratch = mkdtempSync(path.join(parent, 'file-progress-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', path.join(scratch, 'app'))
  vi.stubEnv('AGENTHUB_CUSTOM_TEXT_PAGING', 'off')
  vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_TRACE', 'off')
  const transport = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', transport)
  const client = await import('@/db/client')
  const { db, schema } = client
  try {
    const conversations = await import('@/server/conversation-service')
    const agents = await import('@/server/agent-service')
    const { CustomAgentAdapter } = await import('@/server/adapters/custom-agent-adapter')
    const { agentRegistry } = await import('@/server/adapters/registry')
    const agent = await agents.createCustomAgent({
      name: 'Progress comparison', avatar: '🔬', description: 'Offline replay', capabilities: [],
      systemPrompt: 'Complete the requested file updates.', modelProvider: 'openai-compatible', modelId: model,
      toolNames: ['fs_read', 'fs_write'], skillIds: [], apiKey: 'offline-fixture', apiBaseUrl: 'https://offline.invalid/v1',
    })

    async function run(fixture: Fixture, workspace: string, enabled: boolean) {
      for (const name of Object.keys(fixture.expected)) {
        writeFileSync(path.join(workspace, name), name.endsWith('.json') ? '{}' : '# Draft')
      }
      const { id: conversationId } = await conversations.createConversation({
        mode: 'single', agentIds: [agent.id], boundPath: workspace,
      })
      await conversations.setConversationApprovalMode(conversationId, 'auto')
      class ReplayAdapter extends CustomAgentAdapter {
        override stream(input: AdapterInput, signal: AbortSignal, prepare?: PrepareDeliveryCorrection) {
          expect(input.fileTaskPlan?.targets.map(item => item.path)).toEqual(Object.keys(fixture.expected))
          return super.stream(enabled ? input : { ...input, fileTaskPlan: undefined }, signal, prepare)
        }
      }
      const calls: string[] = []
      // An explicit requestPolicy suppresses the feature, so the offline transport limits request bytes.
      agentRegistry.register(new ReplayAdapter({
        contextBudgetEnabled: true, maxTurns: limits.requests, maxRetries: 0,
        requestSettings: { max_completion_tokens: limits.outputTokens },
        toolPolicy: { beforeTool({ toolName }) {
          if (calls.length >= limits.tools) throw new Error('Replay tool budget exhausted')
          calls.push(toolName)
        } },
      }))
      const script: (Action | 'stop')[] = [...fixture.actions, 'stop']
      if (fixture.repair) script.push(fixture.repair)
      const bodies: string[] = []
      let bytes = 0
      let firstIssues: string[] | undefined
      transport.mockImplementation(async (url, init) => {
        const body = init?.body
        const action = script[bodies.length]
        if (String(url) !== 'https://offline.invalid/v1/chat/completions' || typeof body !== 'string' || !action) {
          throw new Error('Unexpected offline request')
        }
        const size = Buffer.byteLength(body)
        bytes += size
        if (size > limits.requestBytes || bytes > limits.totalBytes) throw new Error('Replay byte budget exhausted')
        bodies.push(body)
        if (action === 'stop') firstIssues = grade(fixture, workspace)
        return scriptedResponse(bodies.length, action)
      })

      const sent = await conversations.sendMessage({ conversationId, content: fixture.prompt })
      expect(sent.runIds).toHaveLength(1)
      const row = await vi.waitFor(() => {
        const run = db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, sent.runIds[0])).get()
        if (!run || run.status === 'running' || run.status === 'queued') throw new Error('Waiting for replay')
        return run
      }, { interval: 10, timeout: 5000 })
      expect(row.status, row.error ?? '').toBe('complete')
      expect(bodies).toHaveLength(script.length)
      expect(calls).toEqual(script.flatMap(action => action === 'stop' ? [] : [action.name]))
      const parts = db.select().from(schema.messages).where(eq(schema.messages.runId, row.id)).all()
        .flatMap(message => message.parts)
      expect(JSON.stringify(parts)).not.toContain('<file_task_progress>')
      const receipts = parts.filter(part => part.type === 'tool_result').sort((a, b) => a.callId.localeCompare(b.callId))
      expect(receipts).toHaveLength(calls.length)
      const checks = parts.flatMap(part => part.type === 'file_delivery_checks' ? part.checks : [])
      expect(checks.map(check => check.path)).toEqual(Object.keys(fixture.expected))
      const finalIssues = grade(fixture, workspace)
      expect(firstIssues).toEqual(fixture.firstIssues ?? [])
      expect(finalIssues).toEqual(fixture.finalIssues ?? [])
      for (const check of checks) {
        expect(check.requirements).toHaveLength(Object.keys(fixture.expected[check.path]).length)
        const wrong = finalIssues.some(issue => issue.split(':')[1] === check.path)
        expect(check.status).toBe(wrong ? 'fail' : 'pass')
      }
      return { bodies, bytes, calls, receipts, checks, firstIssues, finalIssues }
    }

    const pairs = []
    for (const [index, fixture] of fixtures.entries()) {
      const workspace = mkdtempSync(path.join(scratch, 'project-'))
      if (fixture.id === 'evicted-write') {
        for (const letter of ['a', 'b']) writeFileSync(path.join(workspace, `large-${letter}.txt`), letter.repeat(6000))
      }
      const first = await run(fixture, workspace, index % 2 === 1)
      const second = await run(fixture, workspace, index % 2 === 0)
      const [off, on] = index % 2 === 0 ? [first, second] : [second, first]
      expect(on.checks).toEqual(off.checks)
      expect(on.receipts).toEqual(off.receipts)
      let addedTokens = 0
      let addedBytes = 0
      const noteTurns: number[] = []
      for (const [i, raw] of on.bodies.entries()) {
        const request = JSON.parse(raw) as { messages: ChatCompletionMessageParam[] }
        const { messages } = request
        expect(messages.filter(message => message.role === 'user' && message.content === fixture.prompt)).toHaveLength(1)
        const correction = i > fixture.actions.length
        if (i >= 2 && !correction) {
          const note = messages.pop()!
          expect(note.role).toBe('user')
          const content = String(note.content)
          expect(content).toMatch(/^<file_task_progress>\n.*await verification\.\n.*\n<\/file_task_progress>$/u)
          const size = Buffer.byteLength(JSON.stringify(note)) + 1
          expect(size).toBeLessThanOrEqual(2048)
          noteTurns.push(i + 1)
          addedBytes += size
          addedTokens += estimateMessageTokens(note)
          const details = JSON.parse(content.split('\n')[2])
          const failed = fixture.id === 'failed-read' ? 1 : 0
          expect(details.tools).toEqual({ succeeded: i - failed, failed })
          const written = fixture.actions.slice(0, i).filter(action => action.name === 'fs_write')
          expect(details.targets.filter((target: { fsWriteObserved?: boolean }) => target.fsWriteObserved)
            .map((target: { path: string }) => target.path)).toEqual(written.map(action => action.args.path))
          if (fixture.id === 'large-requirement') {
            expect(details.omitted).toBe(1)
            expect(details.pending.map((item: { field: string }) => item.field)).toEqual(['label', 'count', 'ready'])
          }
        }
        if (correction) {
          const feedback = String(messages.at(-1)?.content)
          expect(feedback).toMatch(/^交付检查发现/u)
          if (fixture.id === 'large-requirement') expect(feedback).toContain('$.pattern')
        }
        if (fixture.id === 'evicted-write' && i === fixture.actions.length) {
          expect(messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)).toEqual(['call-3'])
        }
        expect(off.bodies[i]).not.toContain('<file_task_progress>')
        expect(JSON.stringify(request)).toBe(off.bodies[i])
      }
      expect(on.bytes - off.bytes).toBe(addedBytes)
      pairs.push({
        id: fixture.id, requestsPerArm: on.bodies.length, toolsPerArm: on.calls.length, noteTurns,
        requirements: on.checks.reduce((total, item) => total + (item.requirements?.length ?? 0), 0),
        firstIssues: on.firstIssues, finalIssues: on.finalIssues, verdicts: on.checks.map(item => item.status),
        bytesOff: off.bytes, bytesOn: on.bytes, addedBytes, estimatedAddedTokens: addedTokens,
      })
    }
    if (output) writeFileSync(path.join(output, 'file-task-progress.json'),
      JSON.stringify({ provider: 'scripted', realModelRequests: 0, budgetProfile: model, limits, pairs }, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 })
  } finally {
    client.sqlite.close()
    delete (globalThis as { sqlite?: unknown }).sqlite
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(scratch, { recursive: true, force: true })
  }
}, 30_000)
