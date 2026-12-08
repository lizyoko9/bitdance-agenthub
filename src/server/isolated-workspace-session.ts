import { and, eq } from 'drizzle-orm'

import { db, schema } from '@/db/client'
import type { WorkspaceRow } from '@/db/schema'
import type { ArtifactContent } from '@/shared/types'

import { eventBus } from './event-bus'
import { assertIsolatedDirectory, canonicalIsolatedRoot } from './isolated-source'
import type { IsolatedWorkspaceBinding } from './isolated-workspace-types'
import { isPathSafe } from './workspace-utils'

export async function bindIsolatedWorkspace(workspace: WorkspaceRow): Promise<IsolatedWorkspaceBinding> {
  const rootPath = await canonicalIsolatedRoot(workspace)
  if (!isPathSafe(rootPath)) throw new Error('该目录不能作为隔离任务的原项目')
  const identity = await assertIsolatedDirectory(rootPath)
  return {
    workspaceId: workspace.id,
    rootPath,
    device: identity.dev,
    inode: identity.ino,
  }
}

export async function assertIsolatedWorkspaceBinding(
  workspace: WorkspaceRow,
  expected: IsolatedWorkspaceBinding,
): Promise<void> {
  const actual = await bindIsolatedWorkspace(workspace)
  if (actual.workspaceId !== expected.workspaceId || actual.rootPath !== expected.rootPath
    || actual.device !== expected.device || actual.inode !== expected.inode) {
    throw new Error('隔离任务的原项目绑定已变化')
  }
}

export function getIsolatedProjectArtifactId(runId: string): string {
  return `art_isolated_${runId}`
}

export async function publishIsolatedProjectArtifact(conversationId: string, runId: string): Promise<string> {
  const run = db.select({ agentId: schema.agentRuns.agentId, binding: schema.messages.isolatedWorkspaceBinding })
    .from(schema.agentRuns)
    .innerJoin(schema.messages, and(
      eq(schema.messages.id, schema.agentRuns.triggerMessageId),
      eq(schema.messages.conversationId, schema.agentRuns.conversationId),
      eq(schema.messages.role, 'user'),
    ))
    .where(and(
      eq(schema.agentRuns.id, runId),
      eq(schema.agentRuns.conversationId, conversationId),
      eq(schema.agentRuns.status, 'complete'),
    )).get()
  if (!run?.binding) throw new Error('隔离任务已不可用')

  const { getIsolatedChangeset } = await import('./isolated-changeset')
  const review = await getIsolatedChangeset(conversationId, runId)
  if (review?.status !== 'applied') throw new Error('只有已应用的隔离改动可以生成项目产物')

  const artifactId = getIsolatedProjectArtifactId(runId)
  const createdAt = Date.now()
  const title = '隔离任务 · 项目改动'
  const files = review.changes.map(({ path: filePath, sizeBytes }) => ({ path: filePath, sizeBytes }))
  const content: ArtifactContent = { type: 'project', files, agentId: run.agentId }
  const inserted = db.insert(schema.artifacts).values({
    id: artifactId,
    conversationId,
    type: 'project',
    title,
    content,
    version: 1,
    createdByAgentId: run.agentId,
    createdAt,
  }).onConflictDoNothing().run()
  if (inserted.changes === 1) {
    eventBus.publish({
      type: 'artifact.create',
      conversationId,
      timestamp: createdAt,
      artifact: {
        id: artifactId,
        conversationId,
        type: 'project',
        title,
        content,
        version: 1,
        createdByAgentId: run.agentId,
        createdAt,
      },
    })
  }
  return artifactId
}
