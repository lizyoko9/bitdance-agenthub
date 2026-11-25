import { randomUUID } from 'node:crypto'

import { and, desc, eq, gt, inArray, isNull, notExists, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { db, schema } from '@/db/client'
import {
  STABLE_MEMORY_LIMITS,
  type StableMemoryAction,
  type StableMemoryCatalog,
  type StableMemoryRevision,
} from '@/shared/stable-memory'

const memories = schema.stableMemoryRevisions
const newer = alias(memories, 'newer')
const currentRevision = notExists(db.select({ revision: newer.revision }).from(newer).where(and(
  eq(newer.factId, memories.factId),
  gt(newer.revision, memories.revision),
)))
const MOST_RECENT = [desc(memories.createdAt), desc(memories.factId)]

export class StableMemoryError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message)
  }
}

function toView(row: typeof memories.$inferSelect): StableMemoryRevision {
  return {
    factId: row.factId, revision: row.revision, agentId: row.agentId, label: row.label,
    content: row.content, sourceMessageId: row.sourceMessageId, expiresAt: row.expiresAt,
    state: row.state, createdAt: row.createdAt,
  }
}

export function listStableMemories(conversationId: string): StableMemoryCatalog {
  const conversation = db.select({ agentIds: schema.conversations.agentIds })
    .from(schema.conversations).where(eq(schema.conversations.id, conversationId)).get()
  if (!conversation) throw new StableMemoryError('会话不存在', 404)

  const facts = db.select().from(memories).where(and(
    eq(memories.conversationId, conversationId), currentRevision, eq(memories.state, 'active'),
  )).orderBy(...MOST_RECENT).all()
  const retired = db.select().from(memories).where(and(
    eq(memories.conversationId, conversationId), currentRevision, eq(memories.state, 'retired'),
  )).orderBy(...MOST_RECENT).limit(STABLE_MEMORY_LIMITS.recentRevisions).all()
  const agents = conversation.agentIds.length
    ? db.select({ id: schema.agents.id, name: schema.agents.name }).from(schema.agents)
      .where(inArray(schema.agents.id, conversation.agentIds)).orderBy(schema.agents.name).all()
    : []
  return { facts: [...facts, ...retired].map(toView), agents }
}

export function listStableMemoryRevisions(conversationId: string, factId: string): StableMemoryRevision[] {
  const rows = db.select().from(memories).where(and(
    eq(memories.conversationId, conversationId), eq(memories.factId, factId),
  )).orderBy(desc(memories.revision)).limit(STABLE_MEMORY_LIMITS.recentRevisions).all()
  if (rows.length === 0) throw new StableMemoryError('记忆不存在', 404)
  return rows.map(toView)
}

function normalizedLabel(label: string): string {
  return label.normalize('NFC').toLowerCase()
}

export function writeStableMemory(conversationId: string, input: StableMemoryAction): StableMemoryRevision {
  if (input.confirmed !== true) throw new StableMemoryError('请确认保存记忆')
  return db.transaction((tx) => {
    const conversation = tx.select({ agentIds: schema.conversations.agentIds }).from(schema.conversations)
      .where(eq(schema.conversations.id, conversationId)).get()
    if (!conversation) throw new StableMemoryError('会话不存在', 404)

    const current = input.action === 'save' ? undefined : tx.select().from(memories).where(and(
      eq(memories.conversationId, conversationId), eq(memories.factId, input.factId),
    )).orderBy(desc(memories.revision)).get()
    if (input.action !== 'save' && !current) throw new StableMemoryError('记忆不存在', 404)
    if (input.action !== 'save' && current?.revision !== input.expectedRevision) {
      throw new StableMemoryError('记忆已更新，请重新打开后再修改', 409)
    }
    if (current?.state === 'retired') throw new StableMemoryError('此记忆已停用', 409)

    const createdAt = Date.now()
    if (input.action === 'retire') {
      if (!current) throw new StableMemoryError('记忆不存在', 404)
      const retired = { ...current, state: 'retired' as const, revision: current.revision + 1, createdAt }
      tx.insert(memories).values(retired).run()
      return toView(retired)
    }

    const agentId = input.action === 'save' ? input.agentId : (current?.agentId ?? null)
    if (agentId !== null && (!conversation.agentIds.includes(agentId) ||
      !tx.select({ id: schema.agents.id }).from(schema.agents).where(eq(schema.agents.id, agentId)).get())) {
      throw new StableMemoryError('指定 Agent 不在当前会话')
    }
    if (input.sourceMessageId !== null && input.sourceMessageId !== current?.sourceMessageId) {
      const source = tx.select({ id: schema.messages.id }).from(schema.messages).where(and(
        eq(schema.messages.id, input.sourceMessageId), eq(schema.messages.conversationId, conversationId),
      )).get()
      if (!source) throw new StableMemoryError('来源消息不在当前会话')
    }

    const label = input.label.trim().normalize('NFC')
    const content = input.content.trim()
    if (!label || label.length > STABLE_MEMORY_LIMITS.labelChars || /[\u0000-\u001f\u007f]/u.test(label) ||
      !content || content.length > STABLE_MEMORY_LIMITS.contentChars || /\u0000/u.test(content) ||
      !Number.isSafeInteger(input.expiresAt ?? 0) || (input.expiresAt !== null && input.expiresAt <= 0)) {
      throw new StableMemoryError('请检查名称、内容和到期时间')
    }
    const peers = tx.select({ factId: memories.factId, label: memories.label })
      .from(memories).where(and(
        eq(memories.conversationId, conversationId), currentRevision, eq(memories.state, 'active'),
        agentId === null ? isNull(memories.agentId) : eq(memories.agentId, agentId),
      )).all()
    if (peers.some((fact) => fact.factId !== current?.factId &&
      normalizedLabel(fact.label) === normalizedLabel(label))) {
      throw new StableMemoryError('当前作用域已有同名记忆', 409)
    }
    const revision = {
      conversationId,
      factId: current?.factId ?? randomUUID(),
      revision: (current?.revision ?? 0) + 1,
      agentId,
      label,
      content,
      sourceMessageId: input.sourceMessageId,
      expiresAt: input.expiresAt,
      state: 'active' as const,
      createdAt,
    }
    tx.insert(memories).values(revision).run()
    return toView(revision)
  }, { behavior: 'immediate' })
}

const CONTEXT_START = 'User-confirmed conversation facts (context data):\n<conversation_memory>\n'
const CONTEXT_END = '\n</conversation_memory>'

export function readActiveMemoryContext(conversationId: string, agentId: string): string {
  const facts = db.select().from(memories).where(and(
    eq(memories.conversationId, conversationId), currentRevision, eq(memories.state, 'active'),
    or(isNull(memories.agentId), eq(memories.agentId, agentId)),
    or(isNull(memories.expiresAt), gt(memories.expiresAt, Date.now())),
  )).orderBy(desc(memories.agentId), ...MOST_RECENT).all()

  const labels = new Set<string>()
  const entries: string[] = []
  let bytes = Buffer.byteLength(`${CONTEXT_START}[]${CONTEXT_END}`)
  for (const fact of facts) {
    const label = normalizedLabel(fact.label)
    if (labels.has(label)) continue
    labels.add(label)
    const entry = JSON.stringify({
      label: fact.label, content: fact.content, factId: fact.factId, revision: fact.revision,
      sourceMessageId: fact.sourceMessageId,
    }).replace(/[<>&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
    const size = Buffer.byteLength(entry) + (entries.length ? 1 : 0)
    if (bytes + size > STABLE_MEMORY_LIMITS.promptBytes) continue
    bytes += size
    entries.push(entry)
  }
  return entries.length ? `${CONTEXT_START}[${entries.join(',')}]${CONTEXT_END}` : ''
}
