import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import type { FileDeliveryCheck } from '@/shared/file-delivery-check'
import type { IsolatedChangesetView } from '@/shared/isolated-workspace'
import type { IsolatedFile } from '@/server/isolated-workspace-types'

const reportPath = 'report.json'
const current = '{"week":"2026-W49"}\n'
const stale = '{"week":"2026-W48"}\n'
const older = '{"week":"2026-W47"}\n'
const unsafeShape = '{"week":{"value":"2026-W49"}}\n'
const create = '请更新 `report.json`，week 必须等于 `2026-W49`。'
const verify = '请验证 `report.json`，week 必须等于 `2026-W49`。'
const originalRule = 'The report week must be a string.'
const image = process.env.AGENTHUB_DELIVERY_BENCH_WORKER_IMAGE
const output = process.env.AGENTHUB_DELIVERY_BENCH_OUT
const baseline = process.env.AGENTHUB_DELIVERY_BENCH_BASELINE === '1'
const maxTurns = 6

function writeCommand(content: string) {
  return `printf '%s' '${content}' > ${reportPath}`
}

vi.mock('@/server/isolated-worker', async (importOriginal) => {
  const worker = await importOriginal<typeof import('@/server/isolated-worker')>()
  if (process.env.AGENTHUB_DELIVERY_BENCH_WORKER_IMAGE) return worker
  return {
    ...worker,
    verifyIsolatedWorkerAvailable: async () => {},
    startIsolatedWorker: async (initialFiles: IsolatedFile[]) => {
      const files = new Map(initialFiles.map((file) => [file.path, file]))
      return {
        execute: async (name: string, args: { command?: string }) => {
          const content = [current, stale, unsafeShape].find((item) => writeCommand(item) === args.command)
          if (name !== 'bash' || content === undefined) throw new Error('Unexpected scripted worker request')
          files.set(reportPath, { path: reportPath, bytes: Buffer.from(content), mode: 0o644 })
          return { ok: true, value: { exitCode: 0, stdout: '', stderr: '' } }
        },
        seal: async () => ({ files: [...files.values()] }),
        close: async () => {},
      }
    },
  }
})

type ScriptedAction = { name: 'fs_write' | 'bash'; args: Record<string, string> }
type Verdict = 'pass' | 'fail' | 'unverified' | 'absent'
type BenchCase = {
  id: string
  route: 'ordinary' | 'formal' | 'isolated'
  prompt: string
  initial: string
  firstWrite?: string
  repairWrite?: string
  declinesCorrection?: true
  expected: Verdict
  approve?: boolean
}

const cases: BenchCase[] = [
  { id: 'ordinary-repairable-value', route: 'ordinary', prompt: create, initial: older,
    firstWrite: stale, repairWrite: current, expected: 'pass' },
  { id: 'ordinary-still-wrong-after-repair', route: 'ordinary', prompt: create, initial: older,
    firstWrite: stale, repairWrite: stale, expected: 'fail' },
  { id: 'ordinary-first-pass', route: 'ordinary', prompt: create, initial: stale,
    firstWrite: current, expected: 'pass' },
  { id: 'ordinary-unsupported-only', route: 'ordinary', initial: stale, firstWrite: current,
    prompt: '把本周数据保存到 `report.json`，week 必须等于 `2026-W49`。', expected: 'unverified' },
  { id: 'formal-stale-existing', route: 'formal', prompt: create, initial: current, expected: 'fail' },
  { id: 'formal-confirmed-write', route: 'formal', prompt: create, initial: stale,
    firstWrite: current, expected: 'pass' },
  { id: 'formal-read-only', route: 'formal', prompt: verify, initial: current, expected: 'pass' },
  { id: 'isolated-candidate-valid', route: 'isolated', prompt: create, initial: stale,
    firstWrite: current, expected: 'pass', approve: true },
  { id: 'isolated-candidate-invalid', route: 'isolated', prompt: create, initial: current,
    firstWrite: unsafeShape, declinesCorrection: true, expected: 'fail', approve: false },
]

let scratch: string
let client: typeof import('@/db/client')
let conversations: typeof import('@/server/conversation-service')
let agents: typeof import('@/server/agent-service')
let validation: typeof import('@/server/delivery-validation-service')
const fetchMock = vi.fn<typeof fetch>()
const results: object[] = []

function scriptedResponse(index: number, content: string | ScriptedAction) {
  const delta = typeof content === 'string' ? { content } : {
    tool_calls: [{ index: 0, id: `write-${index}`, type: 'function',
      function: { name: content.name, arguments: JSON.stringify(content.args) } }],
  }
  return new Response(`data: ${JSON.stringify({
    id: `fixture-${index}`, object: 'chat.completion.chunk', created: 1, model: 'delivery-fixture',
    choices: [{ index: 0, delta, finish_reason: typeof content === 'string' ? 'stop' : 'tool_calls' }],
  })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

beforeAll(async () => {
  const parent = path.join(process.cwd(), '.agenthub-data')
  mkdirSync(parent, { recursive: true })
  scratch = mkdtempSync(path.join(parent, 'delivery-bench-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', path.join(scratch, 'app'))
  vi.stubEnv('AGENTHUB_CUSTOM_MAX_TURNS', String(maxTurns))
  if (image) vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', image)
  vi.stubGlobal('fetch', fetchMock)
  ;[client, conversations, agents, validation] = await Promise.all([
    import('@/db/client'), import('@/server/conversation-service'), import('@/server/agent-service'),
    import('@/server/delivery-validation-service'),
  ])
})

afterAll(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  if (output && results.length === cases.length) {
    writeFileSync(output, JSON.stringify({
      mode: baseline ? 'before' : 'after', provider: 'scripted', realModelRequests: 0,
      worker: image ? { mode: 'local-docker', image } : { mode: 'scripted-worker-boundary' },
      configuredRunTurns: maxTurns, cases: results,
    }, null, 2) + '\n', { flag: 'wx' })
  }
})

async function activateRule(conversationId: string, agentId: string) {
  const messageId = `requirement-${conversationId}`
  client.db.insert(client.schema.messages).values({
    id: messageId, conversationId, role: 'user', status: 'complete',
    parts: [{ type: 'text', content: originalRule }], createdAt: Date.now(),
  }).run()
  fetchMock.mockResolvedValueOnce(scriptedResponse(0, JSON.stringify({ rules: [{
    id: 'week-string', requirementId: 'r1', title: 'Report week is a string', kind: 'json_shape', input: 'report',
    shape: { types: ['object'], fields: [{ key: 'week', required: true, shape: { types: ['string'] } }] },
  }] })))
  const plan = await validation.createDeliveryDraft(conversationId, {
    action: 'draft', title: 'Report week', agentId, requirements: [{ messageId, quote: originalRule }],
    inputs: [{ alias: 'report', path: reportPath, format: 'json' }],
  }, new AbortController().signal)
  return validation.activateDeliveryRevision(conversationId, {
    action: 'activate', revisionId: plan.id, reviewed: true, fixtures: [],
  }).id
}

function programActor(fixture: BenchCase) {
  let requests = 0
  let repairs = 0
  const write = (content: string): ScriptedAction => fixture.route === 'isolated'
    ? { name: 'bash', args: { command: writeCommand(content) } }
    : { name: 'fs_write', args: { path: reportPath, content } }
  fetchMock.mockReset().mockImplementation(async (url, request) => {
    expect(String(url)).toBe('https://offline.invalid/v1/chat/completions')
    const body = typeof request?.body === 'string' ? request.body : ''
    expect(body).toContain(reportPath)
    const index = ++requests
    if (index > maxTurns) throw new Error('Unexpected number of scripted actor requests')
    if (index === 1 && fixture.firstWrite !== undefined) return scriptedResponse(index, write(fixture.firstWrite))
    const originalTurnRequests = fixture.firstWrite === undefined ? 1 : 2
    if (index > originalTurnRequests && fixture.declinesCorrection) {
      expect(body).toContain('隔离交付检查发现')
      return scriptedResponse(index, 'The draft still needs correction.')
    }
    if (index > originalTurnRequests && fixture.repairWrite !== undefined && requests % 2 === 1) {
      expect(body).toContain('交付检查发现')
      repairs += 1
      return scriptedResponse(index, write(fixture.repairWrite))
    }
    return scriptedResponse(index, 'The report is ready.')
  })
  return () => ({ actorRequests: requests, repairWritesProposed: repairs })
}

function combinedStatus(checks: FileDeliveryCheck[]): Verdict {
  if (!checks.length) return 'absent'
  if (checks.some(({ status }) => status === 'fail')) return 'fail'
  return checks.every(({ status }) => status === 'pass') ? 'pass' : 'unverified'
}

it.each(cases)('$id', async (fixture) => {
  fetchMock.mockReset().mockRejectedValue(new Error('Unexpected request outside the scripted actions'))
  const source = mkdtempSync(path.join(scratch, 'project-'))
  const hostReport = path.join(source, reportPath)
  writeFileSync(hostReport, fixture.initial)
  const agent = await agents.createCustomAgent({
    name: 'Delivery comparison', avatar: '🔬', description: 'Scripted provider', capabilities: [],
    systemPrompt: 'Finish the supplied task.', modelProvider: 'openai-compatible', modelId: 'delivery-fixture',
    toolNames: ['bash', 'fs_write'], skillIds: [], apiKey: 'fixture-key-not-a-credential',
    apiBaseUrl: 'https://offline.invalid/v1',
  })
  const conversation = await conversations.createConversation({ mode: 'single', agentIds: [agent.id], boundPath: source })
  const { id: conversationId } = conversation
  client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
    .where(eq(client.schema.conversations.id, conversationId)).run()
  const revisionId = fixture.route === 'formal' ? await activateRule(conversationId, agent.id) : undefined
  const setupRequests = fetchMock.mock.calls.length
  const metrics = programActor(fixture)

  const { eventBus } = await import('@/server/event-bus')
  let toolCalls = 0
  const off = eventBus.subscribe(({ event }) => {
    if (event.conversationId === conversationId && event.type === 'tool.call') toolCalls += 1
  })
  const started = performance.now()
  const run = await (async () => {
    const sent = await conversations.sendMessage({
      conversationId, content: fixture.prompt, deliveryValidationRevisionId: revisionId,
      isolatedWorkspace: fixture.route === 'isolated' ? true : undefined,
    })
    expect(sent.runIds).toHaveLength(1)
    return vi.waitFor(() => {
      const row = client.db.select().from(client.schema.agentRuns)
        .where(eq(client.schema.agentRuns.id, sent.runIds[0])).get()
      if (!row || !['complete', 'failed', 'aborted'].includes(row.status)) throw new Error('Run is still active')
      return row
    }, { interval: 5, timeout: 20_000 })
  })().finally(off)
  const runId = run.id
  const durationMs = Math.round((performance.now() - started) * 10) / 10
  expect(run.status, run.error ?? '').toBe('complete')
  const checks = client.db.select().from(client.schema.messages).where(eq(client.schema.messages.runId, runId)).all()
    .flatMap(({ parts }) => parts).flatMap((part) => part.type === 'file_delivery_checks' ? part.checks : [])
  const formalStatus = run.deliveryAcceptance?.status
  const status: Verdict = formalStatus === 'pass' || formalStatus === 'fail' || formalStatus === 'unverified'
    ? formalStatus : combinedStatus(checks)

  let reviewStatus: string | undefined
  let decisionStatus: string | undefined
  if (fixture.route === 'isolated') {
    const route = await import('@/app/api/conversations/[id]/isolated-workspace/route')
    const url = `http://localhost/api/conversations/${conversationId}/isolated-workspace`
    const ctx = { params: Promise.resolve({ id: conversationId }) }
    expect(readFileSync(hostReport, 'utf8')).toBe(fixture.initial)
    const snapshot = await route.GET(new Request(`${url}?reviewId=${runId}&path=${reportPath}`), ctx)
    expect(snapshot.status, await snapshot.clone().text()).toBe(200)
    const { review } = await snapshot.json() as { review: IsolatedChangesetView }
    reviewStatus = review.status
    expect(review.changes).toMatchObject([{ path: reportPath, newText: fixture.firstWrite }])
    const decided = await route.POST(new Request(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewId: runId, digest: review.digest, action: fixture.approve ? 'apply' : 'reject' }),
    }), ctx)
    expect(decided.status, await decided.clone().text()).toBe(200)
    decisionStatus = (await decided.json() as { review: IsolatedChangesetView }).review.status
    expect(decisionStatus).toBe(fixture.approve ? 'applied' : 'rejected')
    expect(readFileSync(hostReport, 'utf8')).toBe(fixture.approve ? fixture.firstWrite : fixture.initial)
  }

  const used = metrics()
  const finalHostBytes = readFileSync(hostReport, 'utf8')
  const normalRequests = fixture.firstWrite === undefined ? 1 : 2
  const repairTriggered = !baseline && fixture.repairWrite !== undefined
  expect(used).toEqual({
    actorRequests: normalRequests + Number(repairTriggered || (!baseline && fixture.declinesCorrection === true)),
    repairWritesProposed: Number(repairTriggered),
  })
  expect(toolCalls).toBe(Number(fixture.firstWrite !== undefined) + Number(repairTriggered))
  if (fixture.route !== 'isolated') {
    expect(finalHostBytes).toBe((repairTriggered ? fixture.repairWrite : fixture.firstWrite) ?? fixture.initial)
  }
  results.push({ id: fixture.id, route: fixture.route, expected: fixture.expected, status, durationMs,
    setupRequests, ...used, toolCalls, finalHostReport: JSON.parse(finalHostBytes) as unknown,
    reviewStatus, decisionStatus,
  })
  if (!baseline) expect(status).toBe(fixture.expected)
}, 30_000)
