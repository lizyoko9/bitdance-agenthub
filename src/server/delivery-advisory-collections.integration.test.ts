import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'

function completion(reply: string | { path: string; content?: string }[]) {
  const delta = typeof reply === 'string' ? { content: reply } : {
    tool_calls: reply.map((args, index) => ({
      index, id: 'call-' + args.path, type: 'function',
      function: { name: args.content === undefined ? 'fs_read' : 'fs_write', arguments: JSON.stringify(args) },
    })),
  }
  const chunk = { id: 'offline', model: 'deepseek-flash', object: 'chat.completion.chunk', created: 1,
    choices: [{ index: 0, delta, finish_reason: typeof reply === 'string' ? 'stop' : 'tool_calls' }] }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

it('checks cited records and a conflicting report in one tool-free child without changing either artifact', async () => {
  const facts = [
    { id: 'f1', requirementId: 'line2', quote: 'A-07 账面 12 件，实物 12 件。', values: { sku: 'A-07', expected: 12, actual: 12 } },
    { id: 'f2', requirementId: 'line2', quote: 'B-19 账面 9 件，实物 7 件。', values: { sku: 'B-19', expected: 9, actual: 7 } },
  ]
  const quote = 'reconciliation.json 的 rows 每项是对象，含 sku、expected（账面）、actual（实物）、delta（实物减账面）。'
    + 'pending 为尚未核对的记录条数。audit.md 在「差异核对」小节列出差异 SKU 及带符号的 delta，零差异的无需列入。'
  const source = ['# 库存核对', '本轮完成两项 SKU 核对：' + facts.map(f => f.quote).join(''), quote]
  const collection = { requirementId: 'line3', constraintId: 'c1', input: 'file1', collection: 'rows', key: 'sku' }
  const proposal = {
    facts, constraints: [{ id: 'c1', requirementId: 'line3', quote }],
    deliverables: ['file1', 'file2'].map(input => ({ input, requirementId: 'line3' })),
    rules: [
      { ...collection, id: 'records', title: '来源记录', kind: 'match_facts', factIds: ['f1', 'f2'] },
      { ...collection, id: 'numbers', title: '跨文件差异', kind: 'match_collection', value: 'delta',
        otherInput: 'file2', heading: '差异核对', signed: true, nonzero: true },
    ],
  }
  const rows = facts.map(({ values }) => ({ ...values, delta: values.actual - values.expected }))
  const outputs = [
    { path: 'reconciliation.json', content: JSON.stringify({ rows, pending: 0, note: 'PRIVATE_JSON' }) },
    { path: 'audit.md', content: '# PRIVATE_MARKDOWN\n\n## 差异核对\n- B-19：+2 件。\n' },
  ]
  const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('Unexpected model request'))
    .mockResolvedValueOnce(completion([{ path: 'source.md' }]))
    .mockResolvedValueOnce(completion(outputs))
    .mockResolvedValueOnce(completion('PRIVATE_ACTOR'))
    .mockResolvedValueOnce(completion(JSON.stringify(proposal)))
  vi.resetModules()
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agenthub-collections-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
  vi.stubEnv('AGENTHUB_CUSTOM_SOURCE_CHECKS', 'on')
  vi.stubGlobal('fetch', fetchMock)
  const { db, schema, sqlite } = await import('@/db/client')
  try {
    const { createCustomAgent } = await import('./agent-service')
    const conversations = await import('./conversation-service')
    const agent = await createCustomAgent({
      name: 'Inventory', avatar: '📦', description: 'Offline inventory', capabilities: [], skillIds: [],
      systemPrompt: '先读取工作区中的 source.md，按其中的来源记录和交付规则写文件。source.md 只读。',
      modelProvider: 'deepseek', modelId: 'deepseek-flash', toolNames: ['fs_read', 'fs_write'],
      apiKey: 'offline-fixture', apiBaseUrl: 'https://offline.invalid/v1',
    })
    const { id: conversationId } = await conversations.createConversation({ mode: 'single', agentIds: [agent.id] })
    await conversations.setConversationApprovalMode(conversationId, 'auto')
    const { rootPath } = db.select().from(schema.workspaces).where(eq(schema.workspaces.conversationId, conversationId)).get()!
    writeFileSync(path.join(rootPath, 'source.md'), source.join('\n'))
    const { runIds: [runId] } = await conversations.sendMessage({
      conversationId, content: '请生成 reconciliation.json 和 audit.md。',
    })
    await vi.waitFor(() => {
      const run = db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId)).get()
      expect(run).toMatchObject({ status: 'complete', deliveryAcceptance: null })
    }, { interval: 10, timeout: 3000 })
    const children = db.select().from(schema.agentRuns).where(eq(schema.agentRuns.parentRunId, runId)).all()
    expect(children).toMatchObject([{ status: 'complete' }])
    expect(fetchMock).toHaveBeenCalledTimes(4)
    const body = String(fetchMock.mock.calls[3][1]?.body)
    expect(body).not.toContain('PRIVATE_')
    const request = JSON.parse(body)
    expect(request.tools).toBeUndefined()
    expect(request.max_tokens).toBe(4096)
    expect(request.messages).toHaveLength(2)
    const prompt = JSON.parse(request.messages[1].content)
    expect(prompt.requirements).toEqual(source.map((quote, i) => ({ id: 'line' + (i + 1), quote })))
    for (const term of [...Object.keys(proposal), 'unique_by', 'match_facts', 'match_collection']) {
      expect(prompt.grammar).toContain(term)
    }

    const messages = db.select().from(schema.messages).where(eq(schema.messages.conversationId, conversationId)).all()
    expect(messages.some(message => message.runId === children[0].id)).toBe(false)
    const receipts = messages.filter(message => message.runId === runId)
      .flatMap(message => message.parts).filter(part => part.type === 'file_delivery_checks')
    expect(receipts).toHaveLength(1)
    expect(receipts[0].checks.map(check => check.status)).toEqual(['pass', 'pass'])
    expect(receipts[0].advisory).toMatchObject({
      generatorRunId: children[0].id, status: 'fail',
      checks: expect.arrayContaining([
        expect.objectContaining({ ruleId: 'records', status: 'pass' }),
        expect.objectContaining({ ruleId: 'numbers', status: 'fail' }),
      ]),
    })
    expect(JSON.stringify(receipts)).not.toMatch(/"facts"|"constraints"|"deliverables"|账面 9 件/)
    expect(db.select().from(schema.deliveryValidationRevisions).all()).toHaveLength(0)
    for (const file of outputs) expect(readFileSync(path.join(rootPath, file.path), 'utf8')).toBe(file.content)
  } finally {
    sqlite.close()
    delete (globalThis as { sqlite?: unknown }).sqlite
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
