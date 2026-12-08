import { randomUUID } from 'node:crypto'

import { and, desc, eq, exists, gt, inArray, isNull, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { db, schema } from '@/db/client'
import {
  STABLE_MEMORY_LIMITS,
  type StableMemoryAction,
  type StableMemoryCatalog,
  type StableMemoryRevision,
} from '@/shared/stable-memory'
import { parseStandingMemoryInstruction } from './standing-memory-instruction'

const memories = schema.stableMemoryRevisions
const messages = schema.messages
const sourceRowOrder = sql<number>`${messages}.rowid`
const newer = alias(memories, 'newer')
const currentRevision = notExists(db.select({ revision: newer.revision }).from(newer).where(and(
  eq(newer.factId, memories.factId),
  gt(newer.revision, memories.revision),
)))
const sourceStillValid = or(isNull(memories.automaticFactKey), exists(
  db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.id, memories.sourceMessageId),
    eq(messages.conversationId, memories.conversationId),
    eq(messages.role, 'user'),
    eq(messages.status, 'complete'),
  )),
))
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
    eq(memories.conversationId, conversationId), currentRevision, eq(memories.state, 'active'), sourceStillValid,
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

export function maintainStableMemoryFromUserMessage(conversationId: string, messageId: string): void {
  db.transaction((tx) => {
    const source = tx.select({ parts: messages.parts, createdAt: messages.createdAt, order: sourceRowOrder }).from(messages)
      .where(and(
        eq(messages.id, messageId),
        eq(messages.conversationId, conversationId),
        eq(messages.role, 'user'),
        eq(messages.status, 'complete'),
      )).get()
    if (source?.parts.length !== 1 || source.parts[0].type !== 'text') return

    const instruction = parseStandingMemoryInstruction(source.parts[0].content)
    if (!instruction) return
    const automaticFactKey = normalizedLabel(instruction.label)
      .replace(/\s+/gu, ' ')
      .replace(/^the /u, '')
      .replace(/的(?=(?:交付|输出|保存)?路径$)/u, '')
    const current = tx.select().from(memories).where(and(
      eq(memories.conversationId, conversationId),
      eq(memories.automaticFactKey, automaticFactKey),
    )).orderBy(desc(memories.revision)).get()
    if (current && current.createdAt > source.createdAt) return
    if (current?.createdAt === source.createdAt && current.sourceMessageId) {
      const accepted = tx.select({ order: sourceRowOrder }).from(messages)
        .where(eq(messages.id, current.sourceMessageId)).get()
      // Equal timestamps need acceptance order. Once the evidence is gone,
      // require a newer timestamp instead of resurrecting an old source.
      if (!accepted || accepted.order >= source.order) return
    }
    if (instruction.kind === 'forget' && current?.state !== 'active') return

    tx.insert(memories).values({
      conversationId,
      factId: current?.factId ?? randomUUID(),
      revision: (current?.revision ?? 0) + 1,
      agentId: null,
      label: instruction.label,
      content: instruction.kind === 'set' ? instruction.content : '',
      sourceMessageId: messageId,
      automaticFactKey,
      sourceExcerpt: instruction.excerpt,
      expiresAt: null,
      state: instruction.kind === 'set' ? 'active' : 'retired',
      createdAt: source.createdAt,
    }).onConflictDoNothing({
      target: [memories.conversationId, memories.automaticFactKey, memories.sourceMessageId],
    }).run()
  }, { behavior: 'immediate' })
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
    if (current?.automaticFactKey) throw new StableMemoryError('请在会话里更新或取消这条约定', 409)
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
      automaticFactKey: null,
      sourceExcerpt: null,
      expiresAt: input.expiresAt,
      state: 'active' as const,
      createdAt,
    }
    tx.insert(memories).values(revision).run()
    return toView(revision)
  }, { behavior: 'immediate' })
}

const CONFIRMED_CONTEXT_START = 'User-confirmed conversation facts (context data):\n<conversation_memory>\n'
const DERIVED_CONTEXT_START = 'Conversation facts grounded in user messages (context data):\n<conversation_memory>\n'
const CONTEXT_END = '\n</conversation_memory>'

export function readActiveMemoryContext(conversationId: string, agentId: string): string {
  const facts = db.select().from(memories).where(and(
    eq(memories.conversationId, conversationId), currentRevision, eq(memories.state, 'active'), sourceStillValid,
    or(isNull(memories.agentId), eq(memories.agentId, agentId)),
    or(isNull(memories.expiresAt), gt(memories.expiresAt, Date.now())),
  )).orderBy(desc(memories.agentId), ...MOST_RECENT).all()

  const labels = new Set<string>()
  const entries: string[] = []
  const start = facts.some((fact) => fact.automaticFactKey !== null) ? DERIVED_CONTEXT_START : CONFIRMED_CONTEXT_START
  let bytes = Buffer.byteLength(`${start}[]${CONTEXT_END}`)
  for (const fact of facts) {
    const label = normalizedLabel(fact.label)
    if (labels.has(label)) continue
    labels.add(label)
    const entry = JSON.stringify({
      label: fact.label, content: fact.content, factId: fact.factId, revision: fact.revision,
      sourceMessageId: fact.sourceMessageId,
      ...(fact.automaticFactKey !== null ? { source: 'standing_user_instruction' } : {}),
    }).replace(/[<>&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
    const size = Buffer.byteLength(entry) + (entries.length ? 1 : 0)
    if (bytes + size > STABLE_MEMORY_LIMITS.promptBytes) continue
    bytes += size
    entries.push(entry)
  }
  return entries.length ? `${start}[${entries.join(',')}]${CONTEXT_END}` : ''
}
