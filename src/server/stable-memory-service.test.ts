import { desc, eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { db, schema, sqlite } from '@/db/client'
import type { MessageRow } from '@/db/schema'

import { maintainStableMemoryFromUserMessage, readActiveMemoryContext, writeStableMemory } from './stable-memory-service'

vi.mock('@/db/client', async () => {
  const { default: Database } = await import('better-sqlite3')
  const { drizzle } = await import('drizzle-orm/better-sqlite3')
  const { bootstrapDatabase } = await import('@/db/bootstrap')
  const schema = await import('@/db/schema')
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  bootstrapDatabase(sqlite)
  return { db: drizzle(sqlite, { schema }), schema, sqlite }
})

const ordinary = 'ordinary'
const other = 'other'
const agent = 'custom'
let sequence = 0

function addMessage(
  content: string,
  conversationId = ordinary,
  role: MessageRow['role'] = 'user',
  status: MessageRow['status'] = 'complete',
) {
  const createdAt = ++sequence
  const id = `msg_${createdAt}`
  db.insert(schema.messages).values({
    id, conversationId, role, status, createdAt, parts: [{ type: 'text', content }],
  }).run()
  return id
}

function maintain(content: string, conversationId = ordinary) {
  const id = addMessage(content, conversationId)
  maintainStableMemoryFromUserMessage(conversationId, id)
  return id
}

function revisions(conversationId = ordinary) {
  return db.select().from(schema.stableMemoryRevisions)
    .where(eq(schema.stableMemoryRevisions.conversationId, conversationId))
    .orderBy(desc(schema.stableMemoryRevisions.revision)).all()
}

describe('Harness-owned stable memory', () => {
  beforeEach(() => {
    db.delete(schema.conversations).run()
    for (const id of [ordinary, other]) {
      db.insert(schema.conversations).values({
        id, title: id, mode: 'single', agentIds: [agent], createdAt: 0, updatedAt: 0,
      }).run()
    }
  })
  afterAll(() => sqlite.close())

  it('records exact user evidence once and corrects the same fact from a newer source', () => {
    const first = '以后周报交付路径用 reports/weekly.md。'
    const initialId = maintain(first)
    maintainStableMemoryFromUserMessage(ordinary, initialId)
    maintainStableMemoryFromUserMessage(other, initialId)
    expect(readActiveMemoryContext(ordinary, agent)).toContain('reports/weekly.md')
    expect(readActiveMemoryContext(other, agent)).toBe('')

    const corrected = '以后周报的交付路径改为 `deliverables/weekly.md`。'
    const correctionId = maintain(corrected)
    maintainStableMemoryFromUserMessage(ordinary, correctionId)
    maintainStableMemoryFromUserMessage(ordinary, initialId)

    const rows = revisions()
    expect(rows).toMatchObject([
      { revision: 2, automaticFactKey: '周报交付路径', sourceMessageId: correctionId, sourceExcerpt: corrected },
      { revision: 1, automaticFactKey: '周报交付路径', sourceMessageId: initialId, sourceExcerpt: first },
    ])
    expect(rows[1].factId).toBe(rows[0].factId)
    const context = readActiveMemoryContext(ordinary, agent)
    expect(context).toContain('deliverables/weekly.md')
    expect(context).toContain('"source":"standing_user_instruction"')
    expect(context).not.toContain('reports/weekly.md')
  })

  it('keeps temporary, conditional, quoted and non-user text out of memory', () => {
    for (const text of [
      '这次周报用 reports/weekly.md。',
      '以后周报临时用 reports/weekly.md。',
      '以后周报不用 reports/weekly.md。',
      '以后如果需要再把周报放到 reports/weekly.md。',
      '以后周报用 reports/weekly.md 吗？',
      '以后周报用 reports/weekly.md，报告用 reports/daily.md。',
      '> 以后周报用 reports/weekly.md。',
      '“以后周报用 reports/weekly.md。”',
      '请帮我分析一下\n以后周报用 reports/weekly.md。',
    ]) {
      maintain(text)
    }
    const longTerm = '以后周报用 reports/weekly.md。'
    const actorId = addMessage(longTerm, ordinary, 'agent')
    const incompleteId = addMessage(longTerm, ordinary, 'user', 'streaming')
    maintainStableMemoryFromUserMessage(ordinary, actorId)
    maintainStableMemoryFromUserMessage(ordinary, incompleteId)
    expect(revisions()).toEqual([])
  })

  it('does not replace later evidence when same-millisecond messages are processed out of order', () => {
    const firstId = addMessage('以后周报交付路径用 reports/weekly.md')
    const secondId = addMessage('以后周报交付路径改为 deliverables/weekly.md')
    db.update(schema.messages).set({ createdAt: sequence }).where(eq(schema.messages.id, firstId)).run()

    maintainStableMemoryFromUserMessage(ordinary, secondId)
    maintainStableMemoryFromUserMessage(ordinary, firstId)
    expect(revisions()).toMatchObject([
      { revision: 1, sourceMessageId: secondId, content: 'deliverables/weekly.md' },
    ])
  })

  it('stops injecting a withdrawn latest source, admits fresh evidence, and honors forgetting', () => {
    maintain('以后测试用例目录用 test/cases')
    const amended = maintain('以后测试用例目录改为 test/case-files')
    db.delete(schema.messages).where(eq(schema.messages.id, amended)).run()
    expect(readActiveMemoryContext(ordinary, agent)).toBe('')

    maintain('以后测试用例目录用 test/fixtures')
    expect(readActiveMemoryContext(ordinary, agent)).toContain('test/fixtures')
    const forgetId = maintain('请忘记测试用例目录。')
    maintainStableMemoryFromUserMessage(ordinary, forgetId)
    expect(revisions().map((row) => row.state)).toEqual(['retired', 'active', 'active', 'active'])
    expect(readActiveMemoryContext(ordinary, agent)).toBe('')
  })

  it('stops injecting automatic facts on history clear without changing manual facts', () => {
    const manualSource = addMessage('这是以前手动确认过的全局模板')
    const manual = writeStableMemory(ordinary, {
      action: 'save', confirmed: true, label: '报告模板', content: '标准周报',
      agentId: null, sourceMessageId: manualSource, expiresAt: null,
    })
    maintain('Going forward, use reports/weekly.md for the weekly report path.')
    maintain('From now on, change weekly report path to deliverables/weekly.md.')
    expect(revisions().filter((row) => row.automaticFactKey).map((row) => row.revision)).toEqual([2, 1])

    db.delete(schema.messages).where(eq(schema.messages.conversationId, ordinary)).run()
    const context = readActiveMemoryContext(ordinary, agent)
    expect(context).toContain(manual.factId)
    expect(context).toContain('标准周报')
    expect(context).not.toContain('deliverables/weekly.md')
    expect(revisions().some((row) => row.factId === manual.factId && row.automaticFactKey === null)).toBe(true)
  })
})
