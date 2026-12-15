import { realpathSync } from 'node:fs'

import { eq } from 'drizzle-orm'

import { db, schema } from '@/db/client'
import type { AgentRow, WorkspaceRow } from '@/db/schema'
import { canEditIsolatedProject } from '@/shared/isolated-workspace'
import type { DispatchPlanItem } from '@/shared/types'

import { agentRegistry } from './adapters/registry'
import { collectDependencyClosure } from './dispatch-plan'
import { DispatchCopy } from './dispatch-workspace-copy'
import { isExcludedIsolatedPath } from './isolated-source'
import { isDispatchConversationTool, isIsolatedWorkspaceTool } from './isolated-workspace-types'
import { getEffectiveCwd, isPathWithin } from './workspace-utils'

type Claim = { root: string; isolated: boolean }
type Request = Claim & { admit: () => void }
const globalClaims = globalThis as typeof globalThis & {
  agentHubDispatchClaims?: { active: Set<Claim>; queue: Request[] }
}
const { active, queue } = globalClaims.agentHubDispatchClaims ??= { active: new Set<Claim>(), queue: [] as Request[] }

function conflicts(a: Claim, b: Claim) {
  if (a.root === b.root && a.isolated && b.isolated) return false
  return isPathWithin(a.root, b.root) || isPathWithin(b.root, a.root)
}

function admitReady() {
  // A queued exclusive writer must not be starved by later copies of that project.
  const reserved = [...active]
  for (const request of [...queue]) {
    if (!reserved.some(other => conflicts(request, other))) request.admit()
    reserved.push(request)
  }
}

export function reserveDispatchWriter(claim: Claim, signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const remove = () => {
      signal.removeEventListener('abort', cancel)
      queue.splice(queue.indexOf(request), 1)
    }
    const cancel = () => {
      remove()
      reject(signal.reason)
      admitReady()
    }
    const request: Request = {
      ...claim,
      admit() {
        remove()
        active.add(request)
        resolve(() => { if (active.delete(request)) admitReady() })
      },
    }
    signal.addEventListener('abort', cancel, { once: true })
    queue.push(request)
    admitReady()
  })
}

function canOverlap(task: DispatchPlanItem, plan: DispatchPlanItem[]) {
  const before = new Set(collectDependencyClosure(plan, task.id))
  return plan.some(peer => peer.id !== task.id && !before.has(peer.id) &&
    !collectDependencyClosure(plan, peer.id).includes(task.id))
}

function agentScope(agent: AgentRow) {
  return JSON.stringify([agent.id, agent.adapterName, agent.isOrchestrator, agent.isolatedProjectEdit, agent.toolNames])
}

type RequestScope = { requestText: string; approvedRevisions: string }

function concreteTarget(target: string) {
  const relative = target.trim().replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (/^[a-z]:|[*?\[\]]/i.test(relative)) return false
  try {
    return !isExcludedIsolatedPath(relative)
  } catch {
    return false
  }
}

// A preset can offer deployment even when the approved job only produces project files.
function copyTools(tools: string[], task: DispatchPlanItem, plan: DispatchPlanItem[], scope?: RequestScope) {
  const allowed = tools.filter(name => name !== 'deploy_workspace' && name !== 'deploy_artifact')
  if (!allowed.every(name => isIsolatedWorkspaceTool(name) || isDispatchConversationTool(name))) return
  if (allowed.length === tools.length) return allowed
  if (!scope || task.taskKind !== 'code' || !task.targetPaths?.length || !task.targetPaths.every(concreteTarget)) return
  if (!task.expectedOutputs?.some(output => output.required !== false)
    || task.expectedOutputs.some(output => output.type !== 'project')) return
  for (const input of task.inputs ?? []) {
    const output = plan.find(peer => peer.id === input.fromTaskId)?.expectedOutputs?.find(o => o.id === input.outputId)
    if (!output || output.type === 'web_app') return
  }
  // Text can veto narrowing, but can never authorize tools or select a copy by itself.
  const deployment = /部署|发布|上线|预览|托管|公网|分享链接|下载包|deploy|publish|preview|\bhost(?:ing)?\b|go live|shareable (?:link|url)/iu
  if (scope.approvedRevisions.includes('<omitted ')) return
  if ([scope.requestText, scope.approvedRevisions, JSON.stringify(task)].some(text => deployment.test(text))) return
  return allowed
}

export async function reserveDispatchWorkspace(
  task: DispatchPlanItem, plan: DispatchPlanItem[], workspace: WorkspaceRow, signal: AbortSignal,
  scope?: RequestScope,
) {
  const { agents, conversations, workspaces } = schema
  const currentAgent = () => db.select().from(agents).where(eq(agents.id, task.agentId)).get()
  const agent = currentAgent()
  if (!agent) throw new Error('Dispatch agent no longer exists')
  const adapter = agentRegistry.getAdapter(agent)
  const custom = adapter.name === 'custom' && agentRegistry.usesDefaultCustom()
  const writes = Boolean(task.requiredCommands?.length) ||
    (adapter.name !== 'mock' && (!custom || agent.toolNames.some(name => name === 'bash' || name === 'fs_write')))
  const auto = () => db.select({ mode: conversations.fsWriteApprovalMode }).from(conversations)
    .where(eq(conversations.id, workspace.conversationId)).get()?.mode === 'auto'
  const eligible = writes && custom && workspace.mode === 'local' && !!process.env.AGENTHUB_ISOLATED_WORKER_IMAGE?.trim()
    && canEditIsolatedProject(agent) && auto() && canOverlap(task, plan)
  const copyToolNames = eligible ? copyTools(agent.toolNames, task, plan, scope) : undefined
  const isolated = copyToolNames !== undefined
  const root = realpathSync.native(getEffectiveCwd(workspace))
  const valid = (current: AgentRow | undefined, project: WorkspaceRow | undefined) =>
    !!current && !!project && project.id === workspace.id && project.conversationId === workspace.conversationId
    && project.mode === workspace.mode
    && getEffectiveCwd(project) === getEffectiveCwd(workspace) && realpathSync.native(getEffectiveCwd(project)) === root
    && agentScope(agent) === agentScope(current) && agentRegistry.getAdapter(current) === adapter
    && (!isolated || auto())
  const authorize = () => {
    try {
      return !signal.aborted && valid(currentAgent(),
        db.select().from(workspaces).where(eq(workspaces.id, workspace.id)).get())
    } catch {
      return false
    }
  }
  const release = writes ? await reserveDispatchWriter({ root, isolated }, signal) : undefined
  return {
    release,
    authorize,
    copyToolNames,
    copy: isolated ? new DispatchCopy(workspace, task.agentId, root, authorize) : undefined,
    check(current: AgentRow, project: WorkspaceRow) {
      if (!valid(current, project)) throw new Error('Dispatch workspace or agent permissions changed')
    },
  }
}

export type DispatchWorkspace = Awaited<ReturnType<typeof reserveDispatchWorkspace>>
