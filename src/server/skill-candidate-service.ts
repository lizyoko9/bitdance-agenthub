import { createHash, randomUUID } from 'node:crypto'
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm'

import { db, schema } from '@/db/client'
import { assertDeliveryRevisionEligible, DeliveryValidationError } from '@/server/delivery-validation-service'
import { buildSkillRow } from '@/server/skill-service'
import type {
  SkillCandidateCatalog,
  SkillCandidateDraft,
  SkillCandidateSource,
  SkillCandidateView,
} from '@/shared/skill-candidates'
import { SKILL_NAME_MAX, validateSkillDraft } from '@/shared/skill-validation'

export class SkillCandidateError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 409) {
    super(message)
  }
}

const { agentRuns, conversations, deliveryValidationReceipts, deliveryValidationRevisions, messages,
  skillCandidates, skillCandidateRevisions, skills } = schema
const MAX_CANDIDATES = 50
const MAX_REVISIONS = 16
const MAX_SOURCE_RUNS = 100
type CandidateRow = typeof skillCandidates.$inferSelect
type RevisionRow = typeof skillCandidateRevisions.$inferSelect
type RunRow = typeof agentRuns.$inferSelect
type DbReader = Pick<typeof db, 'select'>

function assertConversation(conversationId: string) {
  const conversation = db.select({ id: conversations.id }).from(conversations)
    .where(eq(conversations.id, conversationId)).get()
  if (!conversation) throw new SkillCandidateError('会话不存在', 404)
}

function verifiedSource(query: DbReader, conversationId: string, run: RunRow) {
  const acceptance = run.deliveryAcceptance
  if (run.conversationId !== conversationId || run.status !== 'complete' || run.finishedAt === null || !run.triggerMessageId
    || acceptance?.status !== 'pass' || !acceptance.receiptId) {
    throw new SkillCandidateError('此 Run 没有通过正式交付验收')
  }
  const trigger = query.select({ id: messages.id }).from(messages).where(and(
    eq(messages.id, run.triggerMessageId),
    eq(messages.conversationId, conversationId),
    eq(messages.role, 'user'),
    eq(messages.status, 'complete'),
    eq(messages.deliveryValidationRevisionId, acceptance.revisionId),
  )).get()
  if (!trigger) throw new SkillCandidateError('此 Run 的正式交付请求绑定已变更')

  const revision = query.select().from(deliveryValidationRevisions).where(and(
    eq(deliveryValidationRevisions.id, acceptance.revisionId),
    eq(deliveryValidationRevisions.conversationId, conversationId),
  )).get()
  if (!revision) throw new SkillCandidateError('找不到此 Run 对应的交付规则版本')
  try {
    assertDeliveryRevisionEligible(conversationId, revision.id)
  } catch (error) {
    if (error instanceof DeliveryValidationError) throw new SkillCandidateError(error.message)
    throw error
  }

  const receipt = query.select().from(deliveryValidationReceipts)
    .where(eq(deliveryValidationReceipts.id, acceptance.receiptId)).get()
  if (!receipt || receipt.revisionId !== revision.id || receipt.result.runId !== run.id
    || receipt.result.status !== 'pass' || receipt.result.checks.length === 0
    || receipt.result.checks.some(({ status }) => status !== 'pass')
    || receipt.definitionDigest !== revision.definitionDigest
    || receipt.engineVersion !== revision.engineVersion) {
    throw new SkillCandidateError('此 Run 的交付回执未通过或与规则版本不匹配')
  }

  const source: SkillCandidateSource = {
    runId: run.id,
    receiptId: receipt.id,
    deliveryRevisionId: revision.id,
    title: revision.title,
    finishedAt: run.finishedAt,
  }
  const evidenceDigest = createHash('sha256').update(JSON.stringify([
    conversationId, run.id, trigger.id, run.finishedAt, revision.id, revision.definitionDigest,
    revision.requirementDigest, receipt.id, receipt.engineVersion, receipt.createdAt, receipt.result,
  ])).digest('hex')
  return { source, evidenceDigest, checkCount: receipt.result.checks.length }
}

function sourceByRunId(query: DbReader, conversationId: string, runId: string) {
  const run = query.select().from(agentRuns).where(and(
    eq(agentRuns.id, runId),
    eq(agentRuns.conversationId, conversationId),
  )).get()
  if (!run) throw new SkillCandidateError('会话中找不到此 Run', 404)
  return verifiedSource(query, conversationId, run)
}

function toView(candidate: CandidateRow, revisions: RevisionRow[]): SkillCandidateView {
  return {
    id: candidate.id,
    runId: candidate.sourceRunId,
    receiptId: candidate.sourceReceiptId,
    deliveryRevisionId: candidate.sourceRevisionId,
    evidenceDigest: candidate.evidenceDigest,
    createdAt: candidate.createdAt,
    revisions: revisions.map(({ revision, draft, createdAt, skillId, publishedAt, retiredAt }) => ({
      revision, draft, createdAt, skillId, publishedAt, retiredAt,
    })),
  }
}

function revisionRows(query: DbReader, candidateId: string) {
  return query.select().from(skillCandidateRevisions)
    .where(eq(skillCandidateRevisions.candidateId, candidateId))
    .orderBy(desc(skillCandidateRevisions.revision)).all()
}

function candidateById(query: DbReader, conversationId: string, candidateId: string) {
  const candidate = query.select().from(skillCandidates).where(and(
    eq(skillCandidates.id, candidateId),
    eq(skillCandidates.conversationId, conversationId),
  )).get()
  if (!candidate) throw new SkillCandidateError('会话中找不到此候选 Skill', 404)
  return candidate
}

function assertCurrentRevision(revisions: RevisionRow[], expectedRevision: number) {
  const current = revisions[0]
  if (!current || current.revision !== expectedRevision) {
    throw new SkillCandidateError('草稿已更新，请刷新后审核最新版本')
  }
  return current
}

function initialDraft(source: SkillCandidateSource, checkCount: number): SkillCandidateDraft {
  return {
    name: `交付复用 · ${source.title}`.replace(/\s+/g, ' ').slice(0, SKILL_NAME_MAX).trim(),
    description: '根据已通过的正式交付验收整理的可复用工作步骤。',
    category: '交付',
    instruction: [
      '## 适用条件',
      '在目标、交付物及验收约束与此 Skill 适用范围一致时使用。',
      '',
      '## 操作步骤',
      '1. 确认当前任务的交付文件、必需内容和可核验的通过条件。',
      '2. 按要求完成交付物，并逐项检查文件内容与当前验收条件。',
      '3. 提供交付位置和校验结果，明确仍需用户确认的事项。',
      '',
      '## 证据与限制',
      `来源回执 ${source.receiptId} 记录了 ${checkCount} 项通过检查。`,
      '审核时请补充可复用的任务专有步骤和适用范围。每次使用时重新确认当前输入和校验规则。',
    ].join('\n'),
  }
}

export function listSkillCandidates(conversationId: string): SkillCandidateCatalog {
  assertConversation(conversationId)
  const candidates = db.select().from(skillCandidates).where(eq(skillCandidates.conversationId, conversationId))
    .orderBy(desc(skillCandidates.createdAt), desc(skillCandidates.id)).all()
  const groupedRevisions = new Map<string, RevisionRow[]>()
  if (candidates.length > 0) {
    const rows = db.select().from(skillCandidateRevisions)
      .where(inArray(skillCandidateRevisions.candidateId, candidates.map(({ id }) => id)))
      .orderBy(desc(skillCandidateRevisions.revision)).all()
    for (const row of rows) {
      const revisions = groupedRevisions.get(row.candidateId)
      if (revisions) revisions.push(row)
      else groupedRevisions.set(row.candidateId, [row])
    }
  }
  const runs = db.select().from(agentRuns).where(and(
    eq(agentRuns.conversationId, conversationId),
    eq(agentRuns.status, 'complete'),
    sql`json_extract(${agentRuns.deliveryAcceptance}, '$.status') = 'pass'`,
  )).orderBy(desc(agentRuns.finishedAt), desc(agentRuns.id)).limit(MAX_SOURCE_RUNS).all()
  const sources: SkillCandidateSource[] = []
  for (const run of runs) {
    try {
      sources.push(verifiedSource(db, conversationId, run).source)
    } catch (error) {
      if (!(error instanceof SkillCandidateError)) throw error
    }
  }
  return { sources, candidates: candidates.map((candidate) => toView(candidate, groupedRevisions.get(candidate.id) ?? [])) }
}

export function createSkillCandidate(conversationId: string, runId: string): SkillCandidateView {
  return db.transaction((tx) => {
    const { source, evidenceDigest, checkCount } = sourceByRunId(tx, conversationId, runId)
    const existing = tx.select().from(skillCandidates).where(and(
      eq(skillCandidates.conversationId, conversationId),
      eq(skillCandidates.sourceReceiptId, source.receiptId),
    )).get()
    if (existing) return toView(existing, revisionRows(tx, existing.id))
    const { total } = tx.select({ total: count() }).from(skillCandidates)
      .where(eq(skillCandidates.conversationId, conversationId)).get() ?? { total: 0 }
    if (total >= MAX_CANDIDATES) throw new SkillCandidateError('此会话已有 50 个候选 Skill')

    const createdAt = Date.now()
    const candidate = tx.insert(skillCandidates).values({
      id: randomUUID(), conversationId, createdAt, evidenceDigest,
      sourceRunId: source.runId, sourceReceiptId: source.receiptId, sourceRevisionId: source.deliveryRevisionId,
    }).returning().get()
    const revision = tx.insert(skillCandidateRevisions).values({
      id: `${candidate.id}:1`, candidateId: candidate.id, revision: 1, createdAt,
      draft: initialDraft(source, checkCount),
    }).returning().get()
    return toView(candidate, [revision])
  }, { behavior: 'immediate' })
}

export function reviseSkillCandidate(
  conversationId: string, candidateId: string, expectedRevision: number, draft: SkillCandidateDraft,
): SkillCandidateView {
  const error = validateSkillDraft(draft)
  if (error) throw new SkillCandidateError(error, 400)
  const normalized = {
    name: draft.name.trim(), description: draft.description.trim(),
    category: draft.category.trim(), instruction: draft.instruction.trim(),
  }
  return db.transaction((tx) => {
    const candidate = candidateById(tx, conversationId, candidateId)
    const revisions = revisionRows(tx, candidate.id)
    const current = assertCurrentRevision(revisions, expectedRevision)
    if (JSON.stringify(current.draft) === JSON.stringify(normalized)) return toView(candidate, revisions)
    if (current.revision >= MAX_REVISIONS) throw new SkillCandidateError('此候选 Skill 已有 16 个草稿版本')
    const revision = current.revision + 1
    const saved = tx.insert(skillCandidateRevisions).values({
      id: `${candidate.id}:${revision}`, candidateId: candidate.id, revision, draft: normalized, createdAt: Date.now(),
    }).returning().get()
    return toView(candidate, [saved, ...revisions])
  }, { behavior: 'immediate' })
}

export function publishSkillCandidate(
  conversationId: string, candidateId: string, expectedRevision: number, reviewed: boolean,
): SkillCandidateView {
  if (!reviewed) throw new SkillCandidateError('请先审核草稿版本', 400)
  return db.transaction((tx) => {
    const candidate = candidateById(tx, conversationId, candidateId)
    const revisions = revisionRows(tx, candidate.id)
    const current = assertCurrentRevision(revisions, expectedRevision)
    if (current.skillId) return toView(candidate, revisions)
    const { source, evidenceDigest } = sourceByRunId(tx, conversationId, candidate.sourceRunId)
    if (source.receiptId !== candidate.sourceReceiptId || source.deliveryRevisionId !== candidate.sourceRevisionId
      || evidenceDigest !== candidate.evidenceDigest) {
      throw new SkillCandidateError('来源证据已变化，当前草稿无法发布')
    }
    const skill = buildSkillRow({ ...current.draft, source: 'user', isGlobalDefault: false })
    tx.insert(skills).values(skill).run()
    const published = tx.update(skillCandidateRevisions).set({ skillId: skill.id, publishedAt: Date.now() })
      .where(eq(skillCandidateRevisions.id, current.id)).returning().get()
    return toView(candidate, [published, ...revisions.slice(1)])
  }, { behavior: 'immediate' })
}

export function retireSkillCandidate(conversationId: string, candidateId: string, revision: number): SkillCandidateView {
  return db.transaction((tx) => {
    const candidate = candidateById(tx, conversationId, candidateId)
    const revisions = revisionRows(tx, candidate.id)
    const current = revisions.find((row) => row.revision === revision)
    if (!current?.skillId) throw new SkillCandidateError('找不到可停用的发布版本', 404)
    if (current.retiredAt !== null) return toView(candidate, revisions)

    const retiredAt = Date.now()
    tx.update(skills).set({ enabled: false, isGlobalDefault: false, updatedAt: retiredAt })
      .where(eq(skills.id, current.skillId)).run()
    const retired = tx.update(skillCandidateRevisions).set({ retiredAt })
      .where(eq(skillCandidateRevisions.id, current.id)).returning().get()
    return toView(candidate, revisions.map((row) => row.id === retired.id ? retired : row))
  }, { behavior: 'immediate' })
}
