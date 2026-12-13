import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DeliveryCatalog, DeliveryPlanView, DeliveryReceiptView } from '@/shared/delivery-validation'
import type { StreamEvent } from '@/shared/types'

const captureHook = vi.hoisted(() => ({
  after: undefined as (() => void) | undefined,
  afterFile: undefined as (() => void) | undefined,
}))
vi.mock('./delivery-validation-snapshot', async (importOriginal) => {
  const original = await importOriginal<typeof import('./delivery-validation-snapshot')>()
  return {
    ...original,
    captureDeliverySnapshots: async (...args: Parameters<typeof original.captureDeliverySnapshots>) => {
      const snapshots = await original.captureDeliverySnapshots(...args)
      captureHook.after?.()
      return snapshots
    },
    captureDeliverySnapshotsWithRoot: async (...args: Parameters<typeof original.captureDeliverySnapshotsWithRoot>) => {
      const snapshots = await original.captureDeliverySnapshotsWithRoot(...args)
      captureHook.afterFile?.()
      return snapshots
    },
  }
})

const requirement = {
  file: 'Provide report.json.',
  shape: 'Each shard record must be a string or null.',
  notes: 'Notes must include the Summary heading.',
  tally: 'The row count must equal deleted plus kept.',
}
const candidate = {
  rules: [
    { id: 'report_file', requirementId: 'r1', title: 'Report exists', kind: 'presence', input: 'report' },
    { id: 'report_shape', requirementId: 'r2', title: 'Codes are scalar', kind: 'json_shape', input: 'report',
      shape: { types: ['object'], values: { types: ['string', 'null'] } } },
    { id: 'notes_heading', requirementId: 'r3', title: 'Summary heading', kind: 'markdown_heading',
      input: 'notes', heading: 'Summary' },
    { id: 'tally', requirementId: 'r4', title: 'Totals agree', kind: 'function', expression: {
      op: 'equals', left: { op: 'count', value: { op: 'input', alias: 'report' } },
      right: { op: 'add',
        left: { op: 'field', value: { op: 'input', alias: 'totals' }, key: 'deleted' },
        right: { op: 'field', value: { op: 'input', alias: 'totals' }, key: 'kept' },
      },
    } },
  ],
}
const fixtures = [
  { ruleId: 'tally', expected: 'pass', inputs: { report: '{"s1":"ABC","s2":null}', totals: '{"deleted":1,"kept":1}' } },
  { ruleId: 'tally', expected: 'fail', inputs: { report: '{"s1":"ABC"}', totals: '{"deleted":1,"kept":1}' } },
]

let dataDir: string
let client: typeof import('@/db/client')
let route: typeof import('@/app/api/conversations/[id]/delivery-validation/route')
const fetchMock = vi.fn<typeof fetch>()

function responseWithCandidate(content: string) {
  return completionResponse({ content }, 'stop')
}

function completionResponse(delta: unknown, finishReason: 'stop' | 'tool_calls') {
  return new Response('data: ' + JSON.stringify({
    id: 'fixture-completion', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function reportWrite(content: string) {
  return completionResponse({
    tool_calls: [{
      index: 0, id: 'fixture_write', type: 'function',
      function: { name: 'fs_write', arguments: JSON.stringify({ path: 'report.json', content }) },
    }],
  }, 'tool_calls')
}

async function openDatabase() {
  client = await import('@/db/client')
  route = await import('@/app/api/conversations/[id]/delivery-validation/route')
}

function closeDatabase() {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
}

beforeEach(async () => {
  vi.resetModules()
  dataDir = mkdtempSync(path.join(tmpdir(), 'agenthub-delivery-test-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
  await openDatabase()
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => responseWithCandidate(JSON.stringify(candidate)))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  captureHook.after = undefined
  captureHook.afterFile = undefined
  closeDatabase()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dataDir, { force: true, recursive: true })
})

async function setup() {
  const { createCustomAgent } = await import('./agent-service')
  const conversations = await import('./conversation-service')
  const agent = await createCustomAgent({
    name: 'Offline validation generator', avatar: '🔬', description: 'Fake transport',
    capabilities: [],
    systemPrompt: 'Unrelated author prompt.',
    modelProvider: 'openai', modelId: 'fixture-model', toolNames: ['bash', 'fs_write'], skillIds: [],
    apiKey: 'fixture-key-not-a-credential', apiBaseUrl: 'https://offline.invalid/v1',
  })
  const conversation = await conversations.createConversation({ mode: 'single', agentIds: [agent.id] })
  const workspace = client.db.select().from(client.schema.workspaces)
    .where(eq(client.schema.workspaces.conversationId, conversation.id)).get()!
  const messageId = 'original-user-requirements'
  client.db.insert(client.schema.messages).values({
    id: messageId, conversationId: conversation.id, role: 'user', status: 'complete',
    parts: [{ type: 'text', content: Object.values(requirement).join('\n') }], createdAt: Date.now(),
  }).run()
  return {
    conversationId: conversation.id, workspace, messageId,
    draft: {
      action: 'draft', title: 'Release report', agentId: agent.id,
      requirements: Object.values(requirement).map((quote) => ({ messageId, quote })),
      inputs: [
        { alias: 'report', path: 'report.json', format: 'json' },
        { alias: 'notes', path: 'notes.md', format: 'markdown' },
        { alias: 'totals', path: 'totals.json', format: 'json' },
      ],
    },
  }
}

async function post(id: string, body: unknown) {
  const response = await route.POST(new Request('http://localhost/api/conversations/' + id + '/delivery-validation', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id }) })
  return { status: response.status, body: await response.json() }
}

async function activate(id: string, draft: unknown) {
  const created = await post(id, draft)
  expect(created.status, JSON.stringify(created.body)).toBe(200)
  const plan = created.body.plan as DeliveryPlanView
  const reviewed = { action: 'activate', revisionId: plan.id, reviewed: true, fixtures }
  const approved = await post(id, reviewed)
  expect(approved.status, JSON.stringify(approved.body)).toBe(200)
  return approved.body.plan as DeliveryPlanView
}

function writeFiles(directory: string, report: string) {
  writeFileSync(path.join(directory, 'report.json'), report)
  writeFileSync(path.join(directory, 'notes.md'), '## Summary\nReviewed output.\n')
  writeFileSync(path.join(directory, 'totals.json'), '{"deleted":1,"kept":1}')
}

async function sendFormal(conversationId: string, revisionId?: string, content = 'Please write the final report.') {
  const messages = await import('@/app/api/conversations/[id]/messages/route')
  const response = await messages.POST(new NextRequest('http://localhost/api/conversations/' + conversationId + '/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content,
      ...(revisionId ? { deliveryValidationRevisionId: revisionId } : {}),
    }),
  }), { params: Promise.resolve({ id: conversationId }) })
  const body = await response.json()
  expect(response.status, JSON.stringify(body)).toBe(202)
  return body.runIds[0] as string
}

async function terminalRun(runId: string) {
  return vi.waitFor(() => {
    const run = client.db.select().from(client.schema.agentRuns).where(eq(client.schema.agentRuns.id, runId)).get()
    if (!run || !['complete', 'failed', 'aborted'].includes(run.status)) throw new Error('Run is not terminal')
    return run
  })
}

function fileDeliveryChecks(runId: string) {
  return client.db.select().from(client.schema.messages).where(eq(client.schema.messages.runId, runId))
    .all().flatMap(({ parts }) => parts).find((part) => part.type === 'file_delivery_checks')?.checks
}

describe('reusable delivery validation through the conversation API', () => {
  it('generates once, requires reviewed examples, and checks new snapshots after restart', async () => {
    const { conversationId, draft, workspace } = await setup()
    const created = await post(conversationId, draft)
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const plan = created.body.plan as DeliveryPlanView
    expect(plan).toMatchObject({ status: 'draft', revision: 1, modelId: 'fixture-model' })
    expect(fetchMock).toHaveBeenCalledOnce()
    const validate = { action: 'validate', revisionId: plan.id }
    expect((await post(conversationId, validate)).status).toBe(400)
    expect((await post(conversationId, {
      action: 'activate', revisionId: plan.id, fixtures: [], reviewed: true,
    })).status).toBe(400)
    expect((await post(conversationId, {
      action: 'activate', revisionId: plan.id, fixtures, reviewed: true,
    })).body.plan.status).toBe('active')

    writeFiles(workspace.rootPath, '{"s1":{"verification_code":"ABC"},"s2":null}')
    const failed = (await post(conversationId, validate)).body.receipt as DeliveryReceiptView
    expect(failed.status).toBe('fail')
    expect(failed.checks.find((check) => check.ruleId === 'report_shape')).toMatchObject({ status: 'fail' })

    closeDatabase()
    vi.resetModules()
    await openDatabase()
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    const passed = (await post(conversationId, validate)).body.receipt as DeliveryReceiptView
    expect(passed.status).toBe('pass')
    expect(passed.inputs[0].sha256).not.toBe(failed.inputs[0].sha256)
    expect(fetchMock).toHaveBeenCalledOnce()

    const catalog = await route.GET(new Request('http://localhost'), { params: Promise.resolve({ id: conversationId }) })
    const output: DeliveryCatalog = await catalog.json()
    expect(output.plans[0].receipts.map((receipt) => receipt.id)).toEqual([passed.id, failed.id])
  })

  it('blocks forged source selection and invalidates a saved plan after its user requirement changes', async () => {
    const { conversationId, draft, messageId } = await setup()
    expect((await post(conversationId, {
      ...draft, requirements: [{ messageId, quote: 'Unwritten requirement' }],
    })).status).toBe(400)
    expect(fetchMock).not.toHaveBeenCalled()
    const active = await activate(conversationId, draft)
    client.db.update(client.schema.messages).set({ parts: [{ type: 'text', content: 'New requirements.' }] })
      .where(eq(client.schema.messages.id, messageId)).run()
    expect((await post(conversationId, { action: 'validate', revisionId: active.id })).status).toBe(400)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('rejects cross-site or non-JSON mutations before starting a generator', async () => {
    const { conversationId, draft } = await setup()
    const context = { params: Promise.resolve({ id: conversationId }) }
    for (const [headers, status] of [
      [{ 'content-type': 'application/json', origin: 'https://unrelated.invalid' }, 403],
      [{ 'content-type': 'text/plain', origin: 'http://localhost' }, 415],
    ] as const) {
      const response = await route.POST(new Request('http://localhost', {
        method: 'POST', headers, body: JSON.stringify(draft),
      }), context)
      expect(response.status).toBe(status)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects duplicate draft properties without letting model JSON parsing collapse them', async () => {
    const { conversationId, draft } = await setup()
    fetchMock.mockResolvedValueOnce(responseWithCandidate('{"rules":[],"rules":' + JSON.stringify(candidate.rules) + '}'))
    const result = await post(conversationId, draft)
    expect(result.status).toBe(400)
    expect(result.body.error).toContain('unique keys')
    expect(client.db.select().from(client.schema.deliveryValidationRevisions).all()).toEqual([])
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('keeps receipts out when a rule is revoked between snapshot capture and commit', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    captureHook.after = () => {
      captureHook.after = undefined
      client.db.update(client.schema.deliveryValidationRevisions).set({ revokedAt: Date.now() })
        .where(eq(client.schema.deliveryValidationRevisions.id, active.id)).run()
    }
    expect((await post(conversationId, { action: 'validate', revisionId: active.id })).status).toBe(400)
    expect(client.db.select().from(client.schema.deliveryValidationReceipts).all()).toEqual([])
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('keeps revisions independently selectable, scopes them to the conversation, and clears derived history', async () => {
    const { conversationId, workspace, draft } = await setup()
    const original = await activate(conversationId, draft)
    const revision = (await post(conversationId, { ...draft, previousRevisionId: original.id })).body.plan
    expect(revision).toMatchObject({ planId: original.planId, revision: 2, status: 'draft' })
    const { createConversation, clearConversationHistory } = await import('./conversation-service')
    const another = await createConversation({ mode: 'single', agentIds: [draft.agentId] })
    expect((await post(another.id, { action: 'validate', revisionId: original.id })).status).toBe(400)

    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    const pass = await post(conversationId, { action: 'validate', revisionId: original.id })
    expect(pass.body.receipt).toMatchObject({ revisionId: original.id, status: 'pass' })
    expect((await post(conversationId, { action: 'validate', revisionId: revision.id })).status).toBe(400)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await clearConversationHistory(conversationId)
    expect(client.db.select().from(client.schema.deliveryValidationRevisions).all()).toEqual([])
    expect(client.db.select().from(client.schema.deliveryValidationReceipts).all()).toEqual([])
  })
})

describe('Hub automatic delivery acceptance', () => {
  it('keeps a real write pending until validation, records only the actual request and isolates correction', async () => {
    vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', 'on')
    vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_TRACE', 'on')
    const { conversationId } = await setup()
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    fetchMock.mockResolvedValueOnce(reportWrite('{}'))
      .mockResolvedValueOnce(reportWrite('{"week":"2026-W47"}'))
      .mockResolvedValueOnce(responseWithCandidate('Report written.'))
      .mockResolvedValueOnce(reportWrite('{"week":"2026-W48"}'))
    const content = '请生成 report.json，week 必须等于 "2026-W48"。'
    const runId = await sendFormal(conversationId, undefined, content)
    expect((await terminalRun(runId)).status).toBe('complete')
    const bodies = fetchMock.mock.calls.map(([, init]) => String(init?.body))
    expect(bodies.map(body => body.includes('<file_task_progress>'))).toEqual([false, false, true, false])
    const request = JSON.parse(bodies[2])
    const note = request.messages.at(-1).content
    expect(note).toContain('report.json')
    expect(note).toContain('"fsWriteObserved":true')
    expect(note).toContain('2026-W48')
    expect(note).not.toContain('2026-W47')
    expect(JSON.parse(bodies[3]).messages.at(-1).content).toContain('交付检查发现')
    const { readCustomContextProjections } = await import('./custom-context-projection-service')
    const [snapshot] = readCustomContextProjections(conversationId, runId, 3)!
    expect(JSON.parse(snapshot.requestJson!)).toEqual(request)
    expect(fileDeliveryChecks(runId)).toMatchObject([{ path: 'report.json', status: 'pass' }])
    const messages = client.db.select().from(client.schema.messages)
      .where(eq(client.schema.messages.conversationId, conversationId)).all()
    expect(JSON.stringify(messages)).not.toContain('<file_task_progress>')
  })

  it.each([
    { name: 'leaves a stale report untouched', next: undefined, status: 'fail', change: 'unchanged', contentStatus: 'fail' },
    { name: 'writes a valid JSON file with the wrong week', next: '2026-W49', status: 'fail', change: 'changed', contentStatus: 'fail' },
    { name: 'writes the requested week', next: '2026-W48', status: 'pass', change: 'changed', contentStatus: 'pass' },
  ])('$name', async ({ next, status, change, contentStatus }) => {
    const { conversationId, workspace } = await setup()
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    const original = '{"week":"2026-W47","rows":[]}'
    const absolutePath = path.join(workspace.rootPath, 'report.json')
    writeFileSync(absolutePath, original)
    if (next) fetchMock.mockResolvedValueOnce(reportWrite(JSON.stringify({ week: next, rows: [] })))
    fetchMock.mockResolvedValueOnce(responseWithCandidate('本周报告已生成。'))

    const runId = await sendFormal(conversationId, undefined,
      '请更新 report.json，week 必须等于 "2026-W48"，rows 必须是数组。')
    const run = await terminalRun(runId)
    expect(run.status).toBe('complete')
    expect(run.deliveryAcceptance).toBeNull()
    expect(fileDeliveryChecks(runId)).toEqual([
      expect.objectContaining({
        path: 'report.json',
        status,
        formatStatus: 'pass',
        sha256: createHash('sha256').update(readFileSync(absolutePath)).digest('hex'),
        evidence: {
          intent: 'update',
          change,
          write: next ? 'verified' : 'unverified',
          beforeSha256: createHash('sha256').update(original).digest('hex'),
        },
        requirements: [
          expect.objectContaining({ location: '$.week', status: contentStatus }),
          expect.objectContaining({ location: '$.rows', status: 'pass' }),
        ],
      }),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(next === '2026-W49' ? 3 : next ? 2 : 1)
  })

  it('corrects a failed draft once and permits only one write to the named file', async () => {
    vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_BUDGET', 'on')
    const { conversationId, workspace } = await setup()
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    const valid = '{"week":"2026-W48"}'
    const writes = [
      { path: 'other.json', content: valid },
      { path: 'report.json', content: valid },
      { path: 'report.json', content: '{}' },
    ]
    fetchMock.mockResolvedValueOnce(reportWrite('{"week":"2026-W47"}'))
      .mockResolvedValueOnce(responseWithCandidate('Report written.'))
      .mockImplementationOnce(async (_url, init) => {
        const repairRequest = JSON.parse(String(init?.body))
        expect(repairRequest.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(['fs_write'])
        expect(repairRequest.messages.at(-1).content).toContain('交付检查发现')
        return completionResponse({ tool_calls: writes.map((write, index) => ({
          index, id: `correction-${index}`, type: 'function',
          function: { name: 'fs_write', arguments: JSON.stringify(write) },
        })) }, 'tool_calls')
      })

    const runId = await sendFormal(conversationId, undefined, '请生成 report.json，week 必须等于 "2026-W48"。')
    expect((await terminalRun(runId)).status).toBe('complete')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fileDeliveryChecks(runId)).toEqual([
      expect.objectContaining({ status: 'pass', sha256: createHash('sha256').update(valid).digest('hex') }),
    ])
    expect(readFileSync(path.join(workspace.rootPath, 'report.json'), 'utf8')).toBe(valid)
    expect(existsSync(path.join(workspace.rootPath, 'other.json'))).toBe(false)
  })

  it('leaves a newer external edit intact when a correction response arrives', async () => {
    const { conversationId, workspace } = await setup()
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    const external = '{"week":"2026-W48","source":"external"}'
    const absolutePath = path.join(workspace.rootPath, 'report.json')
    fetchMock.mockResolvedValueOnce(reportWrite('{"week":"2026-W47"}'))
      .mockResolvedValueOnce(responseWithCandidate('Report written.'))
      .mockImplementationOnce(async () => {
        writeFileSync(absolutePath, external)
        return reportWrite('{"week":"2026-W48"}')
      })
    const runId = await sendFormal(conversationId, undefined, '请生成 report.json，week 必须等于 "2026-W48"。')
    expect((await terminalRun(runId)).status).toBe('complete')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(readFileSync(absolutePath, 'utf8')).toBe(external)
    expect(fileDeliveryChecks(runId)).toEqual([
      expect.objectContaining({ status: 'unverified', evidence: expect.objectContaining({ write: 'unverified' }) }),
    ])
  })

  it('reports external changes without certifying the writer and verifies existing content when requested', async () => {
    const { conversationId, workspace } = await setup()
    const file = path.join(workspace.rootPath, 'report.json')
    writeFileSync(file, '{"week":"2026-W47"}')
    fetchMock.mockImplementationOnce(async () => {
      writeFileSync(file, '{"week":"2026-W48"}')
      return responseWithCandidate('The file changed.')
    })
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Checked.'))

    const changed = await sendFormal(conversationId, undefined, '请更新 report.json，week 必须等于 "2026-W48"。')
    await terminalRun(changed)
    expect(fileDeliveryChecks(changed)).toEqual([expect.objectContaining({
      status: 'unverified', formatStatus: 'pass',
      evidence: expect.objectContaining({ change: 'changed', write: 'unverified' }),
      requirements: [expect.objectContaining({ status: 'pass' })],
    })])

    const verification = await sendFormal(conversationId, undefined, '请校验 report.json，week 必须等于 "2026-W48"。')
    await terminalRun(verification)
    expect(fileDeliveryChecks(verification)).toEqual([expect.objectContaining({
      status: 'pass', evidence: { intent: 'verify', change: 'not_required', write: 'not_required' },
      requirements: [expect.objectContaining({ status: 'pass' })],
    })])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retains a source-data requirement stated before the output path', async () => {
    const { conversationId } = await setup()
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    fetchMock.mockResolvedValueOnce(reportWrite('{"week":"2026-W48"}'))
      .mockResolvedValueOnce(responseWithCandidate('Done.'))

    const runId = await sendFormal(conversationId, undefined,
      '请把本周数据保存到 report.json，week 必须等于 "2026-W48"。')
    expect((await terminalRun(runId)).status).toBe('complete')
    expect(fileDeliveryChecks(runId)).toEqual([expect.objectContaining({
      status: 'unverified',
      evidence: expect.objectContaining({ change: 'created', write: 'verified' }),
      requirements: expect.arrayContaining([
        expect.objectContaining({ requirement: expect.stringContaining('本周数据'), status: 'unverified' }),
        expect.objectContaining({ location: '$.week', status: 'pass' }),
      ]),
    })])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('discards the provisional file receipt when the Run is cancelled during its completion read', async () => {
    const { conversationId, workspace } = await setup()
    writeFileSync(path.join(workspace.rootPath, 'report.json'), '{}')
    const { AgentRunner } = await import('./agent-runner')
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Done.'))
    captureHook.afterFile = () => {
      if (fetchMock.mock.calls.length === 0) return
      captureHook.afterFile = undefined
      const active = client.db.select().from(client.schema.agentRuns)
        .where(eq(client.schema.agentRuns.status, 'running')).get()
      if (active) AgentRunner.abort(active.id)
    }
    const runId = await sendFormal(conversationId, undefined, '请更新 report.json')
    expect((await terminalRun(runId)).status).toBe('aborted')
    expect(fileDeliveryChecks(runId)).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reuses an exact and uniquely eligible formal binding without asking the user to select it again', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    fetchMock.mockResolvedValueOnce(responseWithCandidate('First report.'))
      .mockResolvedValueOnce(responseWithCandidate('Repeated request.'))
      .mockResolvedValueOnce(responseWithCandidate('Ordinary conversation.'))

    const original = await terminalRun(await sendFormal(conversationId, active.id))
    const repeated = await terminalRun(await sendFormal(conversationId))
    expect(repeated.deliveryAcceptance).toMatchObject({ revisionId: active.id, status: 'pass' })
    expect(repeated.deliveryAcceptance?.receiptId).not.toBe(original.deliveryAcceptance?.receiptId)
    const unbound = await terminalRun(await sendFormal(conversationId, undefined, 'What did the final report cover?'))
    expect(unbound.deliveryAcceptance).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('fails an explicit formal update for stale bytes and passes read-only verification of the same snapshot', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Already done.'))
      .mockResolvedValueOnce(responseWithCandidate('Report checked.'))

    const stale = await terminalRun(await sendFormal(conversationId, active.id, 'Update `report.json`.'))
    expect(stale).toMatchObject({ status: 'complete', deliveryAcceptance: { status: 'fail' } })
    expect(stale.deliveryAcceptance?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'report_shape', status: 'pass' }),
      expect.objectContaining({ ruleId: 'run:production', location: 'report.json', status: 'fail' }),
    ]))
    const verification = await terminalRun(await sendFormal(conversationId, active.id, 'Verify `report.json`.'))
    expect(verification.deliveryAcceptance?.status).toBe('pass')
    expect(verification.deliveryAcceptance?.checks?.some(check => check.ruleId === 'run:production')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('requires the final formal snapshot to match the current run write and leaves unchanged rule inputs read-only', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    const outputPath = path.join(workspace.rootPath, 'report.json')
    writeFiles(workspace.rootPath, '{"s1":"OLD","s2":null}')
    const written = '{"s1":"NEW","s2":null}'
    fetchMock.mockResolvedValueOnce(reportWrite(written))
      .mockResolvedValueOnce(responseWithCandidate('Report updated.'))
      .mockResolvedValueOnce(reportWrite('{"s1":"NEXT","s2":null}'))
      .mockImplementationOnce(async () => {
        writeFileSync(outputPath, '{"s1":"EXTERNAL","s2":null}')
        return responseWithCandidate('Report updated.')
      })

    const updated = await terminalRun(await sendFormal(conversationId, active.id, 'Update `report.json`.'))
    const replaced = await terminalRun(await sendFormal(conversationId, active.id, 'Update `report.json`.'))
    expect([updated.deliveryAcceptance?.status, replaced.deliveryAcceptance?.status]).toEqual(['pass', 'unverified'])
    expect(updated.deliveryAcceptance?.checks?.filter(check => check.ruleId === 'run:production')).toEqual([
      expect.objectContaining({ location: 'report.json', status: 'pass' }),
    ])
    const receipt = client.db.select().from(client.schema.deliveryValidationReceipts)
      .where(eq(client.schema.deliveryValidationReceipts.id, updated.deliveryAcceptance!.receiptId!)).get()
    expect(receipt?.result.inputs).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'report.json', sha256: createHash('sha256').update(written).digest('hex') }),
    ]))

    expect(replaced.deliveryAcceptance?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'run:production', location: 'report.json', status: 'unverified' }),
    ]))
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('does not certify an explicit output omitted from the formal rule inputs', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Done.'))

    const run = await terminalRun(await sendFormal(conversationId, active.id, 'Create `other.json`.'))
    expect(run.deliveryAcceptance?.status).toBe('unverified')
    expect(run.deliveryAcceptance?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'run:production', location: 'other.json', status: 'unverified' }),
    ]))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not evaluate explicit formal production on a workspace root replaced during the run', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    fetchMock.mockImplementationOnce(async () => {
      renameSync(workspace.rootPath, workspace.rootPath + '-original')
      mkdirSync(workspace.rootPath)
      writeFiles(workspace.rootPath, '{"s1":{"wrong":true},"s2":null}')
      return responseWithCandidate('Done.')
    })

    const run = await terminalRun(await sendFormal(conversationId, active.id, 'Update `report.json`.'))
    expect(run.deliveryAcceptance?.status).toBe('unverified')
    expect(run.deliveryAcceptance?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'report_shape', status: 'unverified' }),
      expect.objectContaining({ ruleId: 'run:production', status: 'unverified', location: 'report.json' }),
    ]))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('publishes a file check for the last write in a plain chat turn', async () => {
    const { conversationId } = await setup()
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    fetchMock.mockResolvedValueOnce(reportWrite('{'))
      .mockResolvedValueOnce(responseWithCandidate('Report written.'))
      .mockResolvedValueOnce(responseWithCandidate('Correction was unavailable.'))
      .mockResolvedValueOnce(reportWrite('{"s1":"ABC"}'))
      .mockResolvedValueOnce(responseWithCandidate('Report corrected.'))
      .mockResolvedValueOnce(responseWithCandidate('Report inspected again.'))
      .mockResolvedValueOnce(responseWithCandidate('Ordinary discussion.'))

    let previousRunId: string | undefined
    for (const status of ['fail', 'pass'] as const) {
      const runId = await sendFormal(conversationId, undefined, '请生成 report.json')
      const run = await terminalRun(runId)
      const system = client.db.select().from(client.schema.messages).where(eq(client.schema.messages.runId, runId))
        .all().find((message) => message.role === 'system')
      expect(run.status).toBe('complete')
      expect(run.deliveryAcceptance).toBeNull()
      expect(system).toMatchObject({
        parentMessageId: run.triggerMessageId,
        parts: [{ type: 'file_delivery_checks', checks: [
          expect.objectContaining({ path: 'report.json', format: 'json', status, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }),
        ] }],
      })
      previousRunId = runId
    }
    const lastRun = client.db.select().from(client.schema.agentRuns)
      .where(eq(client.schema.agentRuns.id, previousRunId!)).get()!
    const trigger = client.db.select().from(client.schema.messages)
      .where(eq(client.schema.messages.id, lastRun.triggerMessageId!)).get()!
    client.db.update(client.schema.agentRuns).set({ startedAt: trigger.createdAt })
      .where(eq(client.schema.agentRuns.id, lastRun.id)).run()
    const { regenerateLatestResponse } = await import('./conversation-service')
    const regenerated = await regenerateLatestResponse(conversationId)
    expect((await terminalRun(regenerated.runIds[0])).status).toBe('complete')
    expect(client.db.select().from(client.schema.messages).where(eq(client.schema.messages.runId, lastRun.id)).all()).toEqual([])
    expect(fileDeliveryChecks(regenerated.runIds[0])).toEqual([expect.objectContaining({
      status: 'fail', formatStatus: 'pass',
      evidence: expect.objectContaining({ change: 'unchanged', write: 'unverified' }),
    })])

    const ordinaryId = await sendFormal(conversationId, undefined, '解释一下 report.json 里面的字段')
    await terminalRun(ordinaryId)
    expect(client.db.select().from(client.schema.messages).where(eq(client.schema.messages.runId, ordinaryId))
      .all().some((message) => message.role === 'system')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(7)
  })

  it('sends the latest standing fact from ordinary chat without a second model request', async () => {
    vi.stubEnv('AGENTHUB_CUSTOM_CONTEXT_TRACE', 'on')
    const { conversationId } = await setup()
    fetchMock.mockImplementation(async () => responseWithCandidate('Acknowledged.'))
    const oldPath = 'reports/weekly.md'
    const newPath = 'deliverables/weekly.md'
    let factId: string | undefined
    for (const [index, value] of [oldPath, newPath].entries()) {
      const runId = await sendFormal(conversationId, undefined,
        `以后周报交付路径${index === 0 ? '用' : '改为'} ${value}`,
      )
      const run = await terminalRun(runId)
      const projection = client.db.select().from(client.schema.customContextProjections)
        .where(eq(client.schema.customContextProjections.runId, runId)).get()
      const input = JSON.parse(projection?.requestJson ?? '{}') as { messages: { content: string }[] }
      const memory = input.messages.find(({ content }) => content.includes('<conversation_memory>'))?.content ?? ''
      const facts = JSON.parse(memory.split('<conversation_memory>\n')[1]?.split('\n</conversation_memory>')[0] ?? '[]')
      expect(facts).toEqual([expect.objectContaining({
        content: value, revision: index + 1, sourceMessageId: run.triggerMessageId,
      })])
      if (factId) expect(facts[0].factId).toBe(factId)
      factId = facts[0].factId
      if (index === 1) expect(memory).not.toContain(oldPath)
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const { clearConversationHistory } = await import('./conversation-service')
    await clearConversationHistory(conversationId)
    expect(client.db.select().from(client.schema.stableMemoryRevisions)
      .where(eq(client.schema.stableMemoryRevisions.conversationId, conversationId)).all()).toEqual([])
  })

  it('checks the actual last file write, publishes inline, then regenerates with the same rule and a fresh receipt', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    client.db.update(client.schema.conversations).set({ fsWriteApprovalMode: 'auto' })
      .where(eq(client.schema.conversations.id, conversationId)).run()
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    const manual = (await post(conversationId, { action: 'validate', revisionId: active.id })).body.receipt as DeliveryReceiptView
    expect(manual.status).toBe('pass')
    expect(manual.runId).toBeUndefined()
    const { eventBus } = await import('./event-bus')
    const events: StreamEvent[] = []
    const off = eventBus.subscribe(({ event }) => { if (event.conversationId === conversationId) events.push(event) })
    try {
      fetchMock.mockResolvedValueOnce(reportWrite('{"s1":{"verification_code":"ABC"},"s2":null}'))
        .mockResolvedValueOnce(responseWithCandidate('Report written.'))
      const firstRunId = await sendFormal(conversationId, active.id)
      const first = await terminalRun(firstRunId)
      expect(first.status).toBe('complete')
      expect(first.deliveryAcceptance).toMatchObject({ revisionId: active.id, status: 'fail' })
      expect(first.deliveryAcceptance?.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'report_shape', status: 'fail', location: expect.stringContaining('s1') }),
      ]))
      const inline = events.find((e) => e.type === 'message.added' && e.message.runId === firstRunId && e.message.role === 'system')
      const end = events.findIndex((e) => e.type === 'run.end' && e.runId === firstRunId)
      expect(inline).toMatchObject({ message: {
        parts: [{ type: 'delivery_acceptance', acceptance: first.deliveryAcceptance }],
      } })
      expect(events.findIndex((e) => e === inline)).toBeLessThan(end)
      expect(first.deliveryAcceptance?.receiptId).not.toBe(manual.id)

      const { regenerateLatestResponse } = await import('./conversation-service')
      fetchMock.mockResolvedValueOnce(reportWrite('{"s1":"ABC","s2":null}'))
        .mockResolvedValueOnce(responseWithCandidate('Corrected report written.'))
      const regenerated = await regenerateLatestResponse(conversationId)
      const second = await terminalRun(regenerated.runIds[0])
      expect(second.deliveryAcceptance).toMatchObject({ revisionId: active.id, status: 'pass' })
      expect(second.deliveryAcceptance?.receiptId).not.toBe(first.deliveryAcceptance?.receiptId)
      const automaticReceipt = client.db.select().from(client.schema.deliveryValidationReceipts)
        .where(eq(client.schema.deliveryValidationReceipts.id, second.deliveryAcceptance!.receiptId!)).get()
      expect(automaticReceipt?.result.runId).toBe(second.id)
      expect(fetchMock).toHaveBeenCalledTimes(5)

      closeDatabase()
      vi.resetModules()
      await openDatabase()
      const messages = await import('@/app/api/conversations/[id]/messages/route')
      const snapshot = await messages.GET(new NextRequest('http://localhost'), { params: Promise.resolve({ id: conversationId }) })
      expect((await snapshot.json()).messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'system', runId: second.id, parts: [
          { type: 'delivery_acceptance', acceptance: second.deliveryAcceptance },
        ] }),
      ]))
      expect(fetchMock).toHaveBeenCalledTimes(5)
    } finally {
      off()
    }
  })

  it('skips ordinary turns and keeps cancelled or revoked formal runs from getting a receipt', async () => {
    const { conversationId, draft, workspace } = await setup()
    const active = await activate(conversationId, draft)
    writeFiles(workspace.rootPath, '{"s1":"ABC","s2":null}')
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Discussion.'))
    const unbound = await terminalRun(await sendFormal(conversationId))
    expect(unbound.deliveryAcceptance).toBeNull()
    const { AgentRunner } = await import('./agent-runner')
    captureHook.after = () => {
      captureHook.after = undefined
      const run = client.db.select().from(client.schema.agentRuns)
        .where(eq(client.schema.agentRuns.status, 'running')).get()
      if (run) AgentRunner.abort(run.id)
    }
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Candidate prepared.'))
    const cancelled = await terminalRun(await sendFormal(conversationId, active.id))
    expect(cancelled.status).toBe('aborted')
    expect(cancelled.deliveryAcceptance?.status).toBe('not_run')

    captureHook.after = () => {
      captureHook.after = undefined
      client.db.update(client.schema.deliveryValidationRevisions).set({ revokedAt: Date.now() })
        .where(eq(client.schema.deliveryValidationRevisions.id, active.id)).run()
    }
    fetchMock.mockResolvedValueOnce(responseWithCandidate('Candidate prepared.'))
    const revoked = await terminalRun(await sendFormal(conversationId, active.id))
    expect(revoked.status).toBe('complete')
    expect(revoked.deliveryAcceptance?.status).toBe('unverified')
    expect(client.db.select().from(client.schema.deliveryValidationReceipts).all()).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })
})
