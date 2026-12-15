import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const source = 'rows 必须有一行。\n每行的 expected 加 delta 必须等于 actual。'
const configured = '先读取工作区中的 source.md，按其中的来源记录和交付规则写文件。source.md 只读。'
const row = { expected: 9, actual: 7, delta: -2 }
const rows = { op: 'field', value: { op: 'input', alias: 'file1' }, key: 'rows' }
const field = (key: string) => ({ op: 'field', value: { op: 'item' }, key })
const rules = [
  { id: 'size', requirementId: 'line1', title: '记录数量', kind: 'function', expression: {
    op: 'equals', left: { op: 'count', value: rows }, right: { op: 'literal', value: 1 },
  } },
  { id: 'balance', requirementId: 'line2', title: '差额计算', kind: 'function', expression: {
    op: 'every', value: rows, predicate: {
      op: 'equals', left: { op: 'add', left: field('expected'), right: field('delta') }, right: field('actual'),
    },
  } },
]

const fetchMock = vi.fn<typeof fetch>()
let dataDir: string
let client: typeof import('@/db/client')

function completion(content: string, toolName?: string) {
  const delta = toolName ? {
    tool_calls: [{ index: 0, id: 'call-' + toolName, type: 'function', function: { name: toolName, arguments: content } }],
  } : { content }
  const chunk = { id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
    choices: [{ index: 0, delta, finish_reason: toolName ? 'tool_calls' : 'stop' }] }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

beforeEach(async () => {
  vi.resetModules()
  dataDir = mkdtempSync(path.join(tmpdir(), 'agenthub-advisory-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
  vi.stubEnv('AGENTHUB_CUSTOM_SOURCE_CHECKS', undefined)
  vi.stubEnv('AGENTHUB_CUSTOM_TEXT_PAGING', 'off')
  vi.stubGlobal('fetch', fetchMock.mockReset().mockRejectedValue(new Error('Unexpected model request')))
  client = await import('@/db/client')
})

afterEach(() => {
  client.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

async function deliver(options: {
  origin?: 'user' | 'agent' | 'none'
  provider?: 'openai-compatible' | 'deepseek'
  records?: typeof row[]
  read?: 'skip' | 'different version' | 'whole page' | 'partial page'
  repair?: boolean
  invalidOutput?: boolean
  sourceText?: string
  onGenerate?: (directory: string, signal: AbortSignal) => Response | Promise<Response>
  cancel?: boolean
} = {}) {
  const { createCustomAgent } = await import('./agent-service')
  const conversations = await import('./conversation-service')
  const { AgentRunner } = await import('./agent-runner')
  const { db, schema } = client
  const agent = await createCustomAgent({
    name: 'Inventory', avatar: '📦', description: 'Offline delivery', capabilities: [], skillIds: [],
    systemPrompt: options.origin === 'agent' ? configured : 'PRIVATE_AGENT_INSTRUCTIONS',
    modelProvider: options.provider ?? 'openai-compatible',
    modelId: options.provider === 'deepseek' ? 'deepseek-v4-flash' : 'fixture-model', toolNames: ['fs_read', 'fs_write'],
    apiKey: 'offline-fixture', apiBaseUrl: options.provider === 'deepseek' ? undefined : 'https://offline.invalid/v1',
  })
  const { id: conversationId } = await conversations.createConversation({ mode: 'single', agentIds: [agent.id] })
  await conversations.setConversationApprovalMode(conversationId, 'auto')
  const { rootPath } = db.select().from(schema.workspaces).where(eq(schema.workspaces.conversationId, conversationId)).get()!
  const target = path.join(rootPath, 'report.json')
  const sourcePath = path.join(rootPath, 'source.md')
  writeFileSync(sourcePath, options.sourceText ?? source)
  writeFileSync(target, '{"previous":"PRIVATE_ORIGINAL"}')
  const output = JSON.stringify({ rows: options.records ?? [row], note: 'PRIVATE_ARTIFACT' })
  const write = (content: string) => completion(JSON.stringify({ path: 'report.json', content }), 'fs_write')
  if (options.read !== 'skip') fetchMock.mockImplementationOnce(async () => {
    if (options.read === 'different version') writeFileSync(sourcePath, 'Different requirements')
    const page = options.read === 'whole page' ? {} : options.read === 'partial page' ? { maxBytes: 8 } : undefined
    return completion(JSON.stringify({ path: 'source.md', page }), 'fs_read')
  })
  fetchMock.mockImplementationOnce(async () => {
    if (options.read === 'different version') writeFileSync(sourcePath, source)
    return write(options.repair || options.invalidOutput ? '{"rows":false}' : output)
  }).mockResolvedValueOnce(completion('PRIVATE_ACTOR_RESPONSE'))
  if (options.repair) fetchMock.mockResolvedValueOnce(write(output))
  fetchMock.mockImplementationOnce(async (_, init) => options.onGenerate
    ? options.onGenerate(rootPath, init!.signal!) : completion(JSON.stringify({ rules })))
  const content = (options.origin ?? 'user') === 'user'
    ? '请根据 source.md 更新 report.json。rows 必须是数组。' : '请更新 report.json。rows 必须是数组。'
  const { runIds: [runId] } = await conversations.sendMessage({ conversationId, content })
  if (options.cancel) {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { interval: 10, timeout: 3000 })
    expect(AgentRunner.abort(runId)).toBe(true)
  }
  const run = await vi.waitFor(() => {
    const record = db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)).get()
    if (!record || record.status === 'running' || record.status === 'queued') throw new Error('Waiting for delivery')
    return record
  }, { interval: 10, timeout: 3000 })
  expect(run.status, run.error ?? '').toBe(options.cancel ? 'aborted' : 'complete')
  expect(run.deliveryAcceptance).toBeNull()
  const children = db.select().from(schema.agentRuns).where(eq(schema.agentRuns.parentRunId, runId)).all()
  const messages = db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).all()
  const receipts = messages.filter(message => message.runId === runId)
    .flatMap(message => message.parts).filter(part => part.type === 'file_delivery_checks')
  if (!options.cancel) expect(receipts).toHaveLength(1)
  expect(messages.some(message => children.some(child => child.id === message.runId))).toBe(false)
  expect(db.select().from(schema.deliveryValidationRevisions).all()).toHaveLength(0)
  return { conversationId, children, receipt: receipts[0], target, output }
}

it.each([
  { name: 'correct totals', records: [row], status: 'pass', line: 2 },
  { name: 'reversed delta', records: [{ ...row, delta: 2 }], status: 'fail', line: 2 },
  { name: 'empty rows', records: [], status: 'fail', line: 1 },
] as const)('checks $name independently of basic file acceptance', async ({ records, status, line }) => {
  const { children, receipt, target, output } = await deliver({ records: [...records] })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(children).toMatchObject([{ status: 'complete' }])
  expect(receipt.checks).toMatchObject([{ status: 'pass', evidence: { write: 'verified' } }])
  expect(receipt.advisory).toMatchObject({
    status, origin: 'user', sourcePath: 'source.md', sourceSha256: createHash('sha256').update(source).digest('hex'),
    generatorRunId: children[0].id, modelId: 'fixture-model',
    checks: expect.arrayContaining([expect.objectContaining({ line, status })]),
  })
  expect(readFileSync(target, 'utf8')).toBe(output)
  const body = String(fetchMock.mock.calls[3][1]?.body)
  expect(body).not.toContain('PRIVATE_')
  const request = JSON.parse(body)
  expect(request.tools).toBeUndefined()
  expect(request.max_completion_tokens).toBe(4096)
  expect(request.max_tokens).toBeUndefined()
  expect(request.thinking).toBeUndefined()
  expect(request.messages).toHaveLength(2)
  expect(JSON.parse(request.messages[1].content).requirements).toEqual(
    source.split('\n').map((quote, index) => ({ id: 'line' + (index + 1), quote })),
  )
})

it('uses the DeepSeek output limit and disabled thinking only for the advisory request', async () => {
  const { receipt } = await deliver({ provider: 'deepseek' })
  expect(receipt.advisory?.modelId).toBe('deepseek-flash')
  expect(receipt.advisory?.status).toBe('pass')
  const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(requests).toHaveLength(4)
  for (const parent of requests.slice(0, 3)) {
    expect(parent.model).toBe('deepseek-flash')
    expect(parent.max_tokens).toBeUndefined()
    expect(parent.thinking).toBeUndefined()
  }
  expect(requests[3]).toMatchObject({ model: 'deepseek-flash', max_tokens: 4096, thinking: { type: 'disabled' } })
  expect(requests[3].max_completion_tokens).toBeUndefined()
  expect(requests[3].tools).toBeUndefined()
})

it('persists failures alongside rejected suggestions without a retry or a new write', async () => {
  const { receipt, children, target, output } = await deliver({
    provider: 'deepseek', records: [{ ...row, delta: 2 }],
    onGenerate: () => completion(JSON.stringify({ rules: [
      rules[0], { id: 'invalid', requirementId: 'line2', kind: 'unknown' }, { ...rules[1], input: 'file1' },
    ] })),
  })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(readFileSync(target, 'utf8')).toBe(output)
  expect(receipt.checks[0].status).toBe('pass')
  expect(receipt.advisory).toMatchObject({
    status: 'fail', generatorRunId: children[0].id,
    checks: [
      { ruleId: 'size', status: 'pass' },
      { ruleId: 'invalid', status: 'unverified', line: 2 },
      { ruleId: 'balance', status: 'fail', line: 2 },
    ],
  })
})

it('also recognizes a source explicitly designated in the configured Agent instructions', async () => {
  const { conversationId, receipt } = await deliver({ origin: 'agent' })
  expect(receipt.advisory).toMatchObject({ origin: 'agent', sourcePath: 'source.md', status: 'pass' })
  const { getMobileConversationDetail } = await import('./mobile-service')
  const { messages } = await getMobileConversationDetail(conversationId)
  const systemText = messages.filter(message => message.role === 'system')
    .flatMap(message => message.parts).flatMap(part => part.type === 'text' ? [part.content] : []).join('\n')
  expect(systemText).toContain('辅助检查 · ')
  expect(systemText).toContain('source.md')
})

it('checks the final corrected artifact once, after the existing write guard has run', async () => {
  const { receipt, children } = await deliver({ origin: 'agent', repair: true })
  expect(fetchMock).toHaveBeenCalledTimes(5)
  expect(String(fetchMock.mock.calls[3][1]?.body)).toContain('交付检查发现')
  expect(children).toHaveLength(1)
  expect(receipt.checks[0].status).toBe('pass')
  expect(receipt.advisory?.status).toBe('pass')
})

it('does not newly authorize a correction for source-prefixed user instructions', async () => {
  const { receipt, target } = await deliver({ invalidOutput: true })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(readFileSync(target, 'utf8')).toBe('{"rows":false}')
  expect(receipt.checks[0].status).toBe('fail')
  expect(receipt.advisory?.status).toBe('unverified')
})

it('recognizes an explicit fs_read page containing the complete source', async () => {
  const { receipt } = await deliver({ read: 'whole page' })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(receipt.advisory?.status).toBe('pass')
})

it.each(['skip', 'different version', 'partial page', 'oversized', 'too many lines'] as const)(
  'requires complete matching read evidence before generation (%s)', async reason => {
    const sourceText = reason === 'oversized' ? '字'.repeat(5500) : reason === 'too many lines' ? 'x\n'.repeat(33) : source
    const read = reason === 'oversized' || reason === 'too many lines' ? undefined : reason
    const { receipt, children } = await deliver({ read, sourceText })
    expect(fetchMock).toHaveBeenCalledTimes(reason === 'skip' ? 2 : 3)
    expect(children).toHaveLength(0)
    expect(receipt.advisory?.status).toBe('unverified')
  },
)

it.each(['off', 'undeclared', 'evaluation'])('skips the generator for %s runs', async reason => {
  if (reason === 'off') vi.stubEnv('AGENTHUB_CUSTOM_SOURCE_CHECKS', 'off')
  if (reason === 'evaluation') {
    const { agentRegistry } = await import('./adapters/registry')
    const { CustomAgentAdapter } = await import('./adapters/custom-agent-adapter')
    agentRegistry.register(new CustomAgentAdapter({ maxTurns: 3, maxRetries: 0 }))
  }
  const { receipt, children } = await deliver({ origin: reason === 'undeclared' ? 'none' : 'agent' })
  expect(fetchMock).toHaveBeenCalledTimes(3)
  expect(children).toHaveLength(0)
  expect(receipt.advisory).toBeUndefined()
})

it.each(['source.md', 'report.json'])('rejects stale results when %s changes during generation', async file => {
  const { receipt } = await deliver({ onGenerate: directory => {
    writeFileSync(path.join(directory, file), '{}')
    return completion(JSON.stringify({ rules }))
  } })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(receipt.advisory?.status).toBe('unverified')
  if (file === 'report.json') expect(receipt.checks[0].status).not.toBe('pass')
})

it.each(['tool', 'invented source', 'HTTP failure', 'malformed JSON'])('isolates generator errors without retry or write (%s)', async error => {
  const { receipt, target, output, children } = await deliver({ onGenerate: () => {
    if (error === 'HTTP failure') return new Response('Service unavailable', { status: 503 })
    if (error === 'malformed JSON') return completion('Invalid JSON')
    if (error === 'tool') return completion('{"path":"report.json","content":"tampered"}', 'fs_write')
    return completion(JSON.stringify({ rules: [{ ...rules[0], requirementId: 'line999' }] }))
  } })
  expect(fetchMock).toHaveBeenCalledTimes(4)
  expect(readFileSync(target, 'utf8')).toBe(output)
  expect(receipt.checks[0].status).toBe('pass')
  expect(receipt.advisory).toMatchObject({ status: 'unverified', generatorRunId: children[0].id })
})

it('cancels an in-flight generator with its parent without issuing a delivery receipt', async () => {
  const { receipt, children } = await deliver({ cancel: true, onGenerate: (_, signal) =>
    new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  })
  expect(children).toMatchObject([{ status: 'aborted' }])
  expect(receipt).toBeUndefined()
  expect(fetchMock).toHaveBeenCalledTimes(4)
})
