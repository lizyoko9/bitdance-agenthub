import { createHash } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'

import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import { db, schema } from '@/db/client'
import { requestModelId } from '@/shared/model-registry'
import type { PendingDispatchPlan } from '@/shared/types'

import type { CommandCheck } from './dispatch-task-context'
import { getEffectiveCwd } from './workspace-utils'

const { dispatchAttempts: attempts, dispatchReviews: reviews, agentRuns: runs } = schema
type Attempt = typeof attempts.$inferSelect
type Review = typeof reviews.$inferSelect

export function beginAttempt(input: Pick<Attempt, 'id' | 'parentRunId' | 'taskId' | 'agentId' | 'round' | 'attempt'>) {
  const { adapterName, modelProvider, modelId, apiBaseUrl } = schema.agents
  const agent = db.select({ adapterName, modelProvider, modelId, apiBaseUrl }).from(schema.agents)
    .where(eq(schema.agents.id, input.agentId)).get()
  db.insert(attempts).values({ ...input, modelId: agent && requestModelId(agent), status: 'running', startedAt: Date.now() }).run()
}

export function finishAttempt(id: string, result: {
  status: string; error?: string; commandChecks?: CommandCheck[]
}) {
  const status = result.status === 'complete' || result.status === 'aborted' ? result.status : 'failed'
  return db.update(attempts).set({
    status, error: result.error?.slice(0, 512), commandChecks: result.commandChecks, finishedAt: Date.now(),
  }).where(and(eq(attempts.id, id), eq(attempts.status, 'running'))).run().changes === 1
}

export function reviewContext(parentRunId: string) {
  const run = db.select().from(runs).where(eq(runs.id, parentRunId)).get()
  if (!run?.triggerMessageId || run.parentRunId || run.status !== 'running') return
  if (db.select({ id: attempts.id }).from(attempts).where(eq(attempts.parentRunId, parentRunId)).limit(1).get()) return
  const conversation = db.select().from(schema.conversations).where(eq(schema.conversations.id, run.conversationId)).get()
  const workspace = db.select().from(schema.workspaces).where(eq(schema.workspaces.conversationId, run.conversationId)).get()
  const request = db.select().from(schema.messages).where(eq(schema.messages.id, run.triggerMessageId)).get()
  if (conversation?.mode !== 'group' || !workspace || request?.role !== 'user' || request.status !== 'complete'
    || request.conversationId !== run.conversationId || conversation.archived) return
  const agents = db.select().from(schema.agents).where(inArray(schema.agents.id, conversation.agentIds))
    .orderBy(schema.agents.id).all()
  const agent = agents.find(a => a.id === run.agentId)
  if (!agent?.isOrchestrator || agents.length !== conversation.agentIds.length) return
  const latest = db.select({ id: schema.messages.id, parts: schema.messages.parts }).from(schema.messages).where(and(
    eq(schema.messages.conversationId, run.conversationId), eq(schema.messages.role, 'user'),
  )).orderBy(desc(schema.messages.createdAt), desc(sql`${schema.messages}.rowid`)).limit(1).get()
  const root = realpathSync(getEffectiveCwd(workspace))
  const identity = statSync(root, { bigint: true })
  if (!identity.isDirectory()) return
  const scope = {
    parentRunId, conversationId: run.conversationId, agentId: run.agentId, trigger: request.id, parts: request.parts,
    latest, workspaceId: workspace.id, mode: workspace.mode, root,
    dev: String(identity.dev), ino: String(identity.ino), approval: conversation.fsWriteApprovalMode,
    agents: agents.map(a => [a.id, a.isOrchestrator, a.adapterName, a.systemPrompt, a.modelProvider, a.modelId,
      a.apiBaseUrl, a.toolNames, a.skillIds, a.isolatedProjectEdit]),
  }
  const fingerprint = (plan: Review['plan'], feedback: string[]) =>
    createHash('sha256').update(JSON.stringify([scope, plan, feedback])).digest('hex')
  return { fingerprint, agent, workspace, request, agents }
}

export function saveReview(pending: PendingDispatchPlan, round: number, feedback: string[]) {
  const { id, runId: parentRunId, plan, createdAt } = pending
  let fingerprint = ''
  if (round === 1) {
    try {
      fingerprint = reviewContext(parentRunId)?.fingerprint(plan, feedback) ?? ''
    } catch {
      // An inaccessible project can never be resumed after process loss.
    }
  }
  db.insert(reviews).values({
    id, parentRunId, ownerPid: process.pid, round, plan, feedback, createdAt, status: 'pending', fingerprint,
  }).run()
}

export function resolveReview(id: string, status: 'approved' | 'revised' | 'rejected', saveFeedback?: () => void) {
  return db.transaction(tx => {
    const changed = tx.update(reviews).set({ status }).where(and(
      eq(reviews.id, id), eq(reviews.status, 'pending'), eq(reviews.ownerPid, process.pid),
    )).run().changes === 1
    if (changed) saveFeedback?.()
    return changed
  })
}

function gone(pid: number) {
  if (pid === process.pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export function abandonedReviews(conversationId: string) {
  const rows = db.select({ review: reviews }).from(reviews).innerJoin(runs, eq(runs.id, reviews.parentRunId))
    .where(and(eq(runs.conversationId, conversationId), eq(runs.status, 'running')))
    .orderBy(desc(sql`${reviews}.rowid`)).all()
  const latest = new Map<string, Review>()
  for (const { review } of rows) {
    if (!latest.has(review.parentRunId)) latest.set(review.parentRunId, review)
  }
  return [...latest.values()].filter(review => gone(review.ownerPid))
}

export function reclaimReview(row: Review, id: string) {
  return db.update(reviews).set({ id, ownerPid: process.pid }).where(and(
    eq(reviews.id, row.id), eq(reviews.ownerPid, row.ownerPid), eq(reviews.status, 'pending'),
  )).run().changes === 1
}

export function interruptReview(row: Review) {
  const finishedAt = Date.now()
  const error = '调度已中断，无法安全恢复原执行环境。请重新发起任务。'
  db.transaction(tx => {
    const claim = tx.update(reviews).set({ status: 'interrupted', ownerPid: process.pid }).where(and(
      eq(reviews.id, row.id), eq(reviews.ownerPid, row.ownerPid), eq(reviews.status, row.status),
    )).run()
    if (!claim.changes) return
    tx.update(attempts).set({ status: 'interrupted', finishedAt, error })
      .where(and(eq(attempts.parentRunId, row.parentRunId), eq(attempts.status, 'running'))).run()
    for (const match of [eq(runs.parentRunId, row.parentRunId), eq(runs.id, row.parentRunId)]) {
      tx.update(runs).set({ status: 'aborted', error, finishedAt })
        .where(and(match, eq(runs.status, 'running'))).run()
    }
  })
}
