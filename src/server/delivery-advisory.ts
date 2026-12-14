import { createHash } from 'node:crypto'
import path from 'node:path'

import type { WorkspaceRow } from '@/db/schema'
import type { FileDeliveryAdvisory, FileDeliveryTarget } from '@/shared/file-delivery-check'

import { buildAdvisoryContext, evaluateAdvisoryRules } from './delivery-advisory-rules'
import type { DeliveryValidationContext } from './delivery-validation-engine'
import { captureDeliverySnapshotsWithRoot, sameDeliveryWorkspaceIdentity } from './delivery-validation-snapshot'
import type { FileDeliveryAssessment } from './file-delivery-check'
import type { DeliverySource } from './file-delivery-plan'
import { getEffectiveCwd } from './workspace-utils'

type Provenance = Pick<FileDeliveryAdvisory, 'origin' | 'sourcePath' | 'sourceSha256' | 'generatorRunId' | 'modelId'>

export function unverifiedAdvisory(source: Provenance, reason: string): FileDeliveryAdvisory {
  return { ...source, status: 'unverified', reason, checks: [] }
}

export async function bindDeliverySource(
  workspace: WorkspaceRow, source: DeliverySource, targets: readonly FileDeliveryTarget[],
  canRead: boolean, signal: AbortSignal,
) {
  const sourcePath = source.sourcePath
  if (!sourcePath) return { skipped: unverifiedAdvisory(source, '来源不唯一或与交付文件重合。') }
  if (!canRead) return { skipped: unverifiedAdvisory(source, '本轮没有来源文件读取权限。') }
  const descriptor = { alias: 'source', path: sourcePath, format: 'text' as const }
  const capture = () => captureDeliverySnapshotsWithRoot(workspace, [descriptor], signal).catch(() => undefined)
  const initial = await capture()
  const root = initial?.root
  const file = initial?.snapshots.source
  if (!root || file?.status !== 'ready') return { skipped: unverifiedAdvisory(source, '无法安全读取来源文件。') }
  const provenance: Provenance = { ...source, sourceSha256: file.sha256 }
  const context = buildAdvisoryContext(file.text, targets)
  if (!context) return { skipped: unverifiedAdvisory(provenance, '来源为空或超出 16 KiB、32 个非空行的范围。') }

  const absolute = path.resolve(getEffectiveCwd(workspace), sourcePath)
  let matched = false
  let changed = false
  return {
    provenance, context, root,
    observeRead(result: unknown) {
      if (!result || typeof result !== 'object' || !('absolutePath' in result) ||
        typeof result.absolutePath !== 'string' || !path.isAbsolute(result.absolutePath) ||
        path.relative(absolute, result.absolutePath) !== '') return
      let content: string
      if ('page' in result) {
        const page = result.page
        if (!page || typeof page !== 'object' || !('sha256' in page)) return
        if (page.sha256 !== file.sha256) changed = true
        // A digest alone does not prove that the Agent received all the bytes.
        if (!('offsetBytes' in page) || page.offsetBytes !== 0 ||
          !('nextOffsetBytes' in page) || page.nextOffsetBytes !== null ||
          !('contentChunk' in page) || typeof page.contentChunk !== 'string' ||
          !('totalBytes' in page) || page.totalBytes !== Buffer.byteLength(page.contentChunk)) return
        content = page.contentChunk
      } else {
        if (!('truncated' in result) || result.truncated !== false ||
          !('content' in result) || typeof result.content !== 'string') return
        content = result.content
      }
      if (createHash('sha256').update(content).digest('hex') === file.sha256) matched = true
      else changed = true
    },
    async invalidReason() {
      if (!matched) return '本轮未完整读取与起始快照一致的来源。'
      const current = await capture()
      const snapshot = current?.snapshots.source
      if (changed || !current?.root || !sameDeliveryWorkspaceIdentity(root, current.root) ||
        snapshot?.status !== 'ready' || snapshot.sha256 !== file.sha256) return '来源或工作区已发生变化。'
    },
  }
}

type Assessment = FileDeliveryAssessment | undefined

export async function assessDeliverySource(
  binding: Awaited<ReturnType<typeof bindDeliverySource>>,
  before: Assessment,
  reassess: () => Promise<Assessment>,
  generate: (context: DeliveryValidationContext) => Promise<{ generatorRunId: string; modelId: string; candidate: string }>,
): Promise<{ assessment: Assessment; advisory: FileDeliveryAdvisory }> {
  if (binding.skipped) return { assessment: before, advisory: binding.skipped }
  const { provenance, context, root } = binding
  let assessment = before
  const skipped = (reason: string) => ({ assessment, advisory: unverifiedAdvisory(provenance, reason) })
  const invalid = await binding.invalidReason()
  if (invalid) return skipped(invalid)
  if (!before?.root || !sameDeliveryWorkspaceIdentity(root, before.root) || before.checks.some(check => !check.sha256)) {
    return skipped('交付文件缺少稳定快照。')
  }

  const generated = await generate(context).catch(() => undefined)
  // A child request can take seconds. Never publish the parent's earlier snapshot after waiting.
  assessment = await reassess()
  if (!generated) return skipped('辅助规则生成未完成。')
  provenance.generatorRunId = generated.generatorRunId
  provenance.modelId = generated.modelId
  const stale = await binding.invalidReason()
  if (stale) return skipped(stale)
  const snapshots = assessment?.snapshotsByPath
  if (!assessment?.root || !sameDeliveryWorkspaceIdentity(root, assessment.root) || !snapshots ||
    before.checks.some(check => {
      const file = snapshots.get(check.path)
      return file?.status !== 'ready' || file.sha256 !== check.sha256
    })) return skipped('交付文件或工作区在生成规则期间发生变化。')
  try {
    const result = evaluateAdvisoryRules(generated.candidate, context, snapshots)
    return { assessment, advisory: { ...provenance, ...result } }
  } catch {
    return skipped('辅助检查无法完成。')
  }
}
