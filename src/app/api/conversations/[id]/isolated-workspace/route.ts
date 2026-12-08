import { and, eq, isNotNull, isNull } from 'drizzle-orm'
import { z } from 'zod'

import { db, schema } from '@/db/client'
import { getWorkspaceForConversation } from '@/server/fs-service'
import { decideIsolatedChangeset, getIsolatedChangeset, listIsolatedChangesets } from '@/server/isolated-changeset'
import { getIsolatedProjectArtifactId, publishIsolatedProjectArtifact } from '@/server/isolated-workspace-session'
import { canEditIsolatedProject } from '@/shared/isolated-workspace'

export const runtime = 'nodejs'

interface RouteContext {
  params: Promise<{ id: string }>
}

const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
const querySchema = z.strictObject({
  reviewId: idSchema.optional(),
  path: z.string().min(1).max(4096).optional(),
}).refine(({ reviewId, path }) => !path || !!reviewId)
const bodySchema = z.strictObject({
  reviewId: idSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['apply', 'reject']),
})

const MAX_BODY_BYTES = 1024

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

function comesFromCurrentApp(request: Request) {
  const origin = request.headers.get('origin')
  return request.headers.get('sec-fetch-site') !== 'cross-site' && (!origin || origin === new URL(request.url).origin)
}

function reviewableRuns(conversationId: string, runId?: string) {
  const { agentRuns, agents, messages } = schema
  return db.select({ id: agentRuns.id, startedAt: agentRuns.startedAt, adapterName: agents.adapterName,
    isOrchestrator: agents.isOrchestrator, toolNames: agents.toolNames, isolatedProjectEdit: agents.isolatedProjectEdit }).from(agentRuns)
    .innerJoin(agents, eq(agentRuns.agentId, agents.id))
    .innerJoin(messages, eq(agentRuns.triggerMessageId, messages.id))
    .where(and(
      eq(agentRuns.conversationId, conversationId),
      runId ? eq(agentRuns.id, runId) : undefined,
      eq(agentRuns.status, 'complete'),
      isNull(agentRuns.parentRunId),
      eq(messages.conversationId, conversationId),
      eq(messages.role, 'user'),
      eq(messages.status, 'complete'),
      isNotNull(messages.isolatedWorkspaceBinding),
    )).all()
}

async function readDecision(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) return null
  const result = new Uint8Array(MAX_BODY_BYTES)
  let offset = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (offset + value.byteLength > result.byteLength) {
        await reader.cancel()
        return null
      }
      result.set(value, offset)
      offset += value.byteLength
    }
    const parsed = bodySchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.subarray(0, offset))))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  } finally {
    reader.releaseLock()
  }
}

export async function GET(request: Request, { params }: RouteContext) {
  if (!comesFromCurrentApp(request)) return reply({ error: '变更审核仅接受来自当前应用的请求' }, 403)
  const { id } = await params
  const query = querySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams))
  if (!idSchema.safeParse(id).success || !query.success) return reply({ error: '审核请求字段无效' }, 400)
  const { reviewId, path } = query.data

  try {
    if (reviewId) {
      if (!reviewableRuns(id, reviewId).length) return reply({ error: '找不到该隔离任务的变更审核' }, 404)
      const review = await getIsolatedChangeset(id, reviewId, path)
      if (!review || (path && !review.changes.some((change) => change.path === path))) {
        return reply({ error: '找不到请求的变更内容' }, 404)
      }
      return reply({ review })
    }
    const runsById = new Map(reviewableRuns(id).map(({ id: runId, startedAt }) => [runId, startedAt]))
    if (!runsById.size) return reply({ reviews: [], publicationPendingRunIds: [] })
    const reviews = (await listIsolatedChangesets(id)).flatMap((review) => {
      const startedAt = runsById.get(review.runId)
      return startedAt === undefined ? [] : [{ review, startedAt }]
    })
    reviews.sort((left, right) => right.startedAt - left.startedAt)
    const ordered = reviews.map(({ review }) => review)
    const applied = ordered.filter(({ status }) => status === 'applied')
    const { artifacts } = schema
    const projectArtifactIds = applied.length ? new Set(db.select({ id: artifacts.id }).from(artifacts)
      .where(and(eq(artifacts.conversationId, id), eq(artifacts.type, 'project'))).all().map((artifact) => artifact.id)) : new Set<string>()
    const publicationPendingRunIds = applied.map(({ runId }) => runId)
      .filter((runId) => !projectArtifactIds.has(getIsolatedProjectArtifactId(runId)))
    return reply({ reviews: ordered, publicationPendingRunIds })
  } catch {
    return reply({ error: '无法读取隔离任务审核' }, 500)
  }
}

export async function POST(request: Request, { params }: RouteContext) {
  if (!comesFromCurrentApp(request)) return reply({ error: '变更审核仅接受来自当前应用的请求' }, 403)
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return reply({ error: '变更审核请求需要 application/json' }, 415)
  }
  const { id } = await params
  const decision = await readDecision(request)
  if (!idSchema.safeParse(id).success || !decision) return reply({ error: '审核请求字段无效' }, 400)
  const { reviewId, digest, action } = decision

  try {
    const workspace = await getWorkspaceForConversation(id)
    const [producer] = reviewableRuns(id, reviewId)
    if (!workspace || !producer) {
      return reply({ error: '找不到该隔离任务或其工作区' }, 404)
    }
    const existing = await getIsolatedChangeset(id, reviewId)
    if (!existing) return reply({ error: '找不到该隔离任务的变更审核' }, 404)
    if (existing.digest !== digest) return reply({ review: existing, error: '审核版本已变化，请重新确认' }, 409)
    const needsWriteGrant = action === 'apply' && existing.status === 'pending'
    if (needsWriteGrant && !canEditIsolatedProject(producer)) {
      return reply({ error: '该 Agent 已无项目修改权限，可拒绝这批变更' }, 403)
    }
    const review = await decideIsolatedChangeset({
      conversationId: id, runId: reviewId, digest, decision: action, workspace,
      authorize: () => {
        const { workspaces } = schema
        const current = db.select({ id: workspaces.id, mode: workspaces.mode, boundPath: workspaces.boundPath })
          .from(workspaces).where(eq(workspaces.conversationId, id)).get()
        const [run] = reviewableRuns(id, reviewId)
        return !!current && current.id === workspace.id && current.mode === 'local' &&
          current.boundPath === workspace.boundPath && !!run && (!needsWriteGrant || canEditIsolatedProject(run))
      },
    })
    if (action === 'apply' && review.status === 'applied') {
      try {
        await publishIsolatedProjectArtifact(id, reviewId)
      } catch {
        return reply({ review, publicationPending: true })
      }
    }
    const failedApply = action === 'apply' && review.status !== 'applied'
    const failedReject = action === 'reject' && review.status !== 'rejected'
    return reply({ review }, failedApply || failedReject ? 409 : 200)
  } catch {
    return reply({ error: '无法处理隔离任务审核，请刷新审核状态' }, 500)
  }
}
