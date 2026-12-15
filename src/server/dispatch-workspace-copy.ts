import path from 'node:path'

import type { WorkspaceRow } from '@/db/schema'
import type { IsolatedChangeSummary } from '@/shared/isolated-workspace'
import type { DispatchPlanItem, TaskResultReport } from '@/shared/types'

import { classifyBashApproval, waitForBashApproval } from './bash-command-approval'
import { getRequiredExpectedOutputs } from './dispatch-plan'
import { recordRunCommand, recordRunFileWrite, type RunFileEvidence } from './dispatch-run-evidence'
import { evidenceGatesEnabled } from './eval-flags'
import { decideIsolatedChangeset, recordIsolatedChangeset, withSourceLock } from './isolated-changeset'
import { captureIsolatedSource, type IsolatedSource } from './isolated-source'
import { startIsolatedWorker, type IsolatedWorker } from './isolated-worker'
import { ISOLATED_WORKSPACE_PATH, type IsolatedSnapshot, type IsolatedWorkspaceTool } from './isolated-workspace-types'
import { buildProjectFiles } from './project-artifact'
import { findBannedPattern } from './security'
import { toVerificationCommandResult } from './supervisor-command-result'
import type { ToolResult } from './tools/types'
import { assertPathWithinWorkspace, getEffectiveCwd } from './workspace-utils'

function copyPath(raw: string): string {
  const absolute = path.posix.resolve(ISOLATED_WORKSPACE_PATH, raw)
  const relative = path.posix.relative(ISOLATED_WORKSPACE_PATH, absolute)
  if (relative === '..' || relative.startsWith('../')) throw new Error(`Outside the sealed project: ${raw}`)
  return relative
}

// Reports and earlier tool events can refer to a draft that a later command restored.
// Check exact changed files, allowing an unchanged inspected target only when explicitly verified.
function checkFinalFiles(
  task: DispatchPlanItem, report: TaskResultReport | undefined, snapshot: IsolatedSnapshot,
  changes: readonly IsolatedChangeSummary[], workspace: WorkspaceRow,
) {
  const inside = (file: string, target: string) => !target || file === target || file.startsWith(target + '/')
  const changed = new Map(changes.map(change => [change.path, change.kind]))
  const verified: string[] = []
  for (const claim of report?.filesChanged ?? []) {
    const file = copyPath(claim.path)
    if (claim.action === 'verified') {
      if (!snapshot.files.some(entry => inside(entry.path, file))) throw new Error(`Verified path missing from sealed copy: ${claim.path}`)
      verified.push(file)
      continue
    }
    const expected = claim.action === 'created' ? 'added' : claim.action
    if (!changed.has(file) || (expected && changed.get(file) !== expected)) {
      throw new Error(`Sealed diff does not confirm reported ${claim.action ?? 'change'}: ${claim.path}`)
    }
  }
  const targets = (task.targetPaths ?? []).map(copyPath)
  for (const target of targets) {
    if (!changes.some(change => inside(change.path, target)) && !verified.some(file => inside(file, target))) {
      throw new Error(`Sealed diff is missing target path: ${target}`)
    }
  }
  if (!getRequiredExpectedOutputs(task).some(output => output.type === 'project')) return
  const files = buildProjectFiles(changes.map(change => ({
    path: change.path, absolutePath: assertPathWithinWorkspace(workspace, change.path),
  })), getEffectiveCwd(workspace))
  if (!files.length || (targets.length && !files.some(file => targets.some(target => inside(file.path, target))))) {
    throw new Error(`Task "${task.id}" is missing required project output in the sealed diff`)
  }
}

export class DispatchCopy {
  private source?: IsolatedSource
  private worker?: IsolatedWorker

  constructor(
    private workspace: WorkspaceRow,
    private agentId: string,
    private root: string,
    private authorize: () => boolean,
  ) {}

  private check(signal: AbortSignal) {
    signal.throwIfAborted()
    if (!this.authorize()) throw new Error('Dispatch workspace or permissions changed during isolation')
  }

  async start(signal: AbortSignal) {
    this.check(signal)
    if (this.worker) return
    // A different copy can be applying several files while this task is queued.
    this.source ??= await withSourceLock(this.root, () => {
      this.check(signal)
      return captureIsolatedSource(this.workspace)
    })
    this.check(signal)
    if (this.source.root !== this.root) throw new Error('Dispatch source changed during capture')
    this.worker = await startIsolatedWorker(this.source.files, signal)
  }

  async execute(runId: string, name: IsolatedWorkspaceTool, args: unknown, signal: AbortSignal): Promise<ToolResult> {
    this.check(signal)
    if (!this.worker) throw new Error('Dispatch copy is not ready')
    if (name === 'bash') {
      if (!args || typeof args !== 'object' || !('command' in args) || typeof args.command !== 'string') {
        return { ok: false, error: 'Invalid isolated command' }
      }
      const command = args.command
      if (findBannedPattern(command, 'posix')) return { ok: false, error: 'Command rejected by safety policy' }
      const approval = classifyBashApproval(command, 'posix')
      if (approval.required) {
        const cwd = 'cwd' in args && typeof args.cwd === 'string' ? args.cwd : '.'
        const approved = await waitForBashApproval({
          conversationId: this.workspace.conversationId, agentId: this.agentId, runId, command,
          cwd: path.posix.resolve(ISOLATED_WORKSPACE_PATH, cwd), reason: approval.reason, signal,
        })
        if (!approved) return { ok: false, error: 'User rejected command execution: ' + approval.reason }
        this.check(signal)
      }
      const result = await this.worker.execute('bash', args, signal)
      if (result.ok) {
        const verification = toVerificationCommandResult(result, { command }, false)
        recordRunCommand(runId, {
          command, cwd: this.originalPath(verification.cwd), exitCode: verification.exitCode,
          timedOut: verification.timedOut, isError: !verification.ok, error: verification.error,
        })
      }
      return result
    }
    const result = await this.worker.execute(name, args, signal)
    if (name === 'fs_write' && result.ok && result.value && typeof result.value === 'object' &&
        'absolutePath' in result.value && typeof result.value.absolutePath === 'string') {
      const absolutePath = this.originalPath(result.value.absolutePath)
      recordRunFileWrite(runId, { absolutePath, path: path.relative(getEffectiveCwd(this.workspace), absolutePath) })
    }
    return result
  }

  private originalPath(inCopy?: string) {
    if (!inCopy || !path.posix.isAbsolute(inCopy)) throw new Error('Missing path in isolated execution receipt')
    return assertPathWithinWorkspace(this.workspace, path.posix.relative(ISOLATED_WORKSPACE_PATH, inCopy))
  }

  // Failed attempts keep their worker. Only a verified result may seal and publish files.
  async apply(runId: string, signal: AbortSignal, task: DispatchPlanItem, report?: TaskResultReport): Promise<RunFileEvidence[]> {
    this.check(signal)
    if (!this.worker || !this.source) throw new Error('Dispatch copy is not ready')
    const snapshot = await this.worker.seal(signal)
    await this.close()
    this.check(signal)
    const conversationId = this.workspace.conversationId
    const review = await recordIsolatedChangeset({
      conversationId, runId, source: this.source, snapshot,
      checkChanges: changes => {
        if (evidenceGatesEnabled()) checkFinalFiles(task, report, snapshot, changes, this.workspace)
      },
    })
    if (!review) return []
    if (review.status !== 'pending') {
      const blocked = review.changes.find(change => change.reason)
      throw new Error(`Unsupported dispatch change: ${blocked?.path} (${blocked?.reason ?? review.status})`)
    }
    const receipt = await decideIsolatedChangeset({
      conversationId, runId, workspace: this.workspace, digest: review.digest, decision: 'apply',
      authorize: () => !signal.aborted && this.authorize(),
    })
    if (receipt.status !== 'applied') throw new Error(`Dispatch merge ${receipt.status}: ${receipt.error ?? runId}`)
    return receipt.changes.map(change => ({
      path: change.path, absolutePath: assertPathWithinWorkspace(this.workspace, change.path),
      bytes: change.sizeBytes, sha256: change.newSha256 ?? undefined, applied: 'auto',
    }))
  }

  async close() {
    await this.worker?.close()
    this.worker = undefined
  }
}
