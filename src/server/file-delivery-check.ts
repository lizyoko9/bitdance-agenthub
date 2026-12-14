import path from 'node:path'

import type { WorkspaceRow } from '@/db/schema'
import type { DeliverySnapshot } from '@/server/delivery-validation-engine'
import {
  captureDeliverySnapshotsWithRoot,
  sameDeliveryWorkspaceIdentity,
  type DeliveryWorkspaceIdentity,
} from '@/server/delivery-validation-snapshot'
import { getEffectiveCwd } from '@/server/workspace-utils'
import type {
  FileDeliveryCheck,
  FileDeliveryCheckStatus,
  FileDeliveryEvidence,
  FileDeliveryRequirementCheck,
  FileDeliveryTarget,
} from '@/shared/file-delivery-check'

import type { FileDeliveryPlan } from './file-delivery-plan'
import { evaluateFileDeliveryRequirements } from './file-delivery-requirements'

export { selectFileDeliveryTargets } from './file-delivery-plan'

export type FileDeliveryBaselineFile = { status: 'ready'; sha256: string } | { status: 'missing' | 'unavailable' }

export interface FileDeliveryBaseline {
  root?: DeliveryWorkspaceIdentity
  files: ReadonlyMap<string, FileDeliveryBaselineFile>
}

export interface FileDeliveryAssessment {
  checks: FileDeliveryCheck[]
  root?: DeliveryWorkspaceIdentity
  snapshotsByPath?: ReadonlyMap<string, DeliverySnapshot>
}

function validationInputs(plan: FileDeliveryPlan) {
  return plan.targets.map((target, index) => ({ ...target, alias: `delivery-${index}` }))
}

export async function captureFileDeliveryBaseline(
  workspace: WorkspaceRow,
  plan: FileDeliveryPlan,
  signal: AbortSignal,
): Promise<FileDeliveryBaseline> {
  const inputs = validationInputs(plan)
  const { root, snapshots } = await captureDeliverySnapshotsWithRoot(workspace, inputs, signal)
  const files = new Map<string, FileDeliveryBaselineFile>()
  for (const { alias, path } of inputs) {
    const snapshot = snapshots[alias]
    files.set(path, snapshot.status === 'ready'
      ? { status: 'ready', sha256: snapshot.sha256 }
      : { status: snapshot.status })
  }
  return { root, files }
}

function stableSnapshot(snapshot: DeliverySnapshot, confirmation: DeliverySnapshot): DeliverySnapshot {
  if (snapshot.status !== confirmation.status ||
    (snapshot.status === 'ready' && confirmation.status === 'ready' && snapshot.sha256 !== confirmation.sha256)) {
    return { status: 'unavailable', reason: '文件在检查期间发生变化。' }
  }
  return snapshot
}

function checkFormat(
  target: FileDeliveryTarget,
  snapshot: DeliverySnapshot,
): { formatStatus: FileDeliveryCheckStatus; reason?: string } {
  if (snapshot.status !== 'ready') {
    return snapshot.status === 'missing'
      ? { formatStatus: 'fail', reason: '文件不存在。' }
      : { formatStatus: 'unverified', reason: snapshot.reason }
  }
  if (target.format === 'json') {
    try {
      JSON.parse(snapshot.text)
    } catch {
      return { formatStatus: 'fail', reason: 'JSON 语法无效。' }
    }
  }
  return { formatStatus: 'pass' }
}

function classifyEvidence(
  intent: FileDeliveryPlan['intent'],
  before: FileDeliveryBaselineFile | undefined,
  after: DeliverySnapshot,
  writtenDigest: string | undefined,
): FileDeliveryEvidence {
  if (intent === 'verify') return { intent, change: 'not_required', write: 'not_required' }

  const evidence: FileDeliveryEvidence = { intent, change: 'unverified', write: 'unverified' }
  if (before?.status === 'ready') evidence.beforeSha256 = before.sha256
  if (after.status !== 'ready') return evidence

  if (before?.status === 'missing') evidence.change = 'created'
  if (before?.status === 'ready') evidence.change = before.sha256 === after.sha256 ? 'unchanged' : 'changed'
  if (writtenDigest === after.sha256) evidence.write = 'verified'
  return evidence
}

function evaluateFileDeliveryCheck(
  target: FileDeliveryTarget,
  snapshot: DeliverySnapshot,
  evidence: FileDeliveryEvidence,
  requirements: readonly FileDeliveryRequirementCheck[],
): FileDeliveryCheck {
  const { formatStatus, reason: formatReason } = checkFormat(target, snapshot)
  const failedRequirement = requirements.find((requirement) => requirement.status === 'fail')
  const unverifiedRequirement = requirements.find((requirement) => requirement.status === 'unverified')
  const check: FileDeliveryCheck = {
    ...target,
    status: 'pass',
    ...(snapshot.status === 'ready' ? { sha256: snapshot.sha256 } : {}),
    evidence,
    formatStatus,
    requirements: [...requirements],
  }

  if (formatStatus === 'fail' || failedRequirement || evidence.change === 'unchanged') {
    return {
      ...check,
      status: 'fail',
      reason: formatStatus === 'fail' ? formatReason
        : failedRequirement ? failedRequirement.reason ?? '文件内容未满足明确要求。'
          : '文件内容与执行前一致，本轮没有交付新内容。',
    }
  }
  if (formatStatus === 'unverified' || unverifiedRequirement ||
    evidence.change === 'unverified' || evidence.write === 'unverified') {
    return {
      ...check,
      status: 'unverified',
      reason: formatStatus === 'unverified' ? formatReason
        : unverifiedRequirement ? unverifiedRequirement.reason ?? '部分明确要求暂时无法验证。'
          : evidence.change === 'unverified' ? '缺少可靠的执行前快照，无法确认本轮是否产出新内容。'
            : '已观察到内容变化，缺少本轮写入该内容的确切证据。',
    }
  }
  return check
}

function pathKey(absolutePath: string): string {
  const resolved = path.resolve(absolutePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function evaluateFileDeliverySnapshots(
  plan: FileDeliveryPlan,
  snapshotsByPath: ReadonlyMap<string, DeliverySnapshot>,
  baselineFiles: ReadonlyMap<string, FileDeliveryBaselineFile> | undefined,
  writesByPath: ReadonlyMap<string, string>,
): FileDeliveryCheck[] {
  const requirementsByPath = evaluateFileDeliveryRequirements(plan, snapshotsByPath)
  return plan.targets.map((target) => {
    const snapshot = snapshotsByPath.get(target.path) ?? { status: 'unavailable', reason: '没有可用的文件快照。' }
    const evidence = classifyEvidence(plan.intent, baselineFiles?.get(target.path), snapshot, writesByPath.get(target.path))
    return evaluateFileDeliveryCheck(target, snapshot, evidence, requirementsByPath.get(target.path) ?? [])
  })
}

export async function checkFileDelivery(
  workspace: WorkspaceRow,
  plan: FileDeliveryPlan,
  baseline: FileDeliveryBaseline | undefined,
  writes: ReadonlyMap<string, string>,
  signal: AbortSignal,
  retainSnapshots = false,
): Promise<FileDeliveryAssessment> {
  signal.throwIfAborted()
  if (plan.targets.length === 0) return { checks: [] }

  const inputs = validationInputs(plan)
  const first = await captureDeliverySnapshotsWithRoot(workspace, inputs, signal)
  const confirmation = await captureDeliverySnapshotsWithRoot(workspace, inputs, signal)
  signal.throwIfAborted()

  const sameCompletionRoot = first.root && confirmation.root && sameDeliveryWorkspaceIdentity(first.root, confirmation.root)
  const sameBaselineRoot = plan.intent === 'verify' || !baseline?.root ||
    (first.root && sameDeliveryWorkspaceIdentity(baseline.root, first.root))
  const scopeChanged = !!(first.root || confirmation.root || baseline?.root) && (!sameCompletionRoot || !sameBaselineRoot)
  const root = scopeChanged ? undefined : confirmation.root
  const snapshotsByPath = new Map<string, DeliverySnapshot>()
  for (const input of inputs) {
    snapshotsByPath.set(input.path, scopeChanged
      ? { status: 'unavailable', reason: '工作目录在执行或检查期间发生变化。' }
      : stableSnapshot(first.snapshots[input.alias], confirmation.snapshots[input.alias]))
  }

  const normalizedWrites = new Map(Array.from(writes, ([absolutePath, digest]) => [pathKey(absolutePath), digest]))
  const workspacePath = getEffectiveCwd(workspace)
  const writesByPath = new Map<string, string>()
  for (const target of plan.targets) {
    const digest = normalizedWrites.get(pathKey(path.resolve(workspacePath, target.path)))
    if (digest) writesByPath.set(target.path, digest)
  }
  const checks = evaluateFileDeliverySnapshots(plan, snapshotsByPath, baseline?.root && root ? baseline.files : undefined, writesByPath)
  return { root, checks, ...(retainSnapshots ? { snapshotsByPath } : {}) }
}
