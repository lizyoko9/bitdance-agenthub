import type { PrepareDeliveryCorrection } from './adapters/custom-agent-adapter'
import type { FileDeliveryPlan } from './file-delivery-plan'
import { checkIsolatedFileDelivery, hasCompleteIsolatedInventory, type IsolatedSource } from './isolated-changeset'
import {
  IsolatedWorkerCleanupError, MAX_ISOLATED_STAGE_FILES, startIsolatedWorker, type IsolatedWorker,
} from './isolated-worker'
import type { IsolatedSnapshot } from './isolated-workspace-types'

function onlyTargetContentsChanged(draft: IsolatedSnapshot, next: IsolatedSnapshot, targets: Set<string>): boolean {
  if (draft.files.length !== next.files.length || !hasCompleteIsolatedInventory(next)) return false
  const byPath = new Map(next.files.map(file => [file.path, file]))
  return draft.files.every(file => {
    const other = byPath.get(file.path)
    return !!other && other.mode === file.mode && (targets.has(file.path) || file.bytes.equals(other.bytes))
  })
}

export class IsolatedDeliveryCorrection {
  private worker?: IsolatedWorker
  private targets = new Set<string>()
  private otherStatuses = new Map<string, string>()
  private workerFailed = false
  private batchSucceeded = false
  outcome?: string

  constructor(
    private source: IsolatedSource,
    private plan: FileDeliveryPlan,
    private getDraft: () => Promise<IsolatedSnapshot>,
    private signal: AbortSignal,
  ) {}

  prepare: PrepareDeliveryCorrection = async () => {
    if (this.plan.intent === 'verify') return
    const draft = await this.getDraft()
    if (draft.files.length > MAX_ISOLATED_STAGE_FILES || draft.files.some(file => file.mode > 0o777)
      || !hasCompleteIsolatedInventory(draft)) return
    const checks = checkIsolatedFileDelivery(this.source, draft, this.plan, this.signal)
    const failures = checks.filter(check => check.status === 'fail' && check.sha256
      && check.evidence?.write === 'verified' && ['created', 'changed'].includes(check.evidence.change)
      && (check.formatStatus === 'fail' || check.requirements?.some(item => item.status === 'fail')))
    if (!failures.length) return
    this.targets = new Set(failures.map(check => check.path))
    this.otherStatuses = new Map(checks.filter(check => !this.targets.has(check.path)).map(check => [check.path, check.status]))
    this.outcome = '未采用补写，保留首次封存的草稿。'
    const feedback = failures.map(check => ({
      path: check.path, reason: check.reason,
      requirements: check.requirements?.filter(item => item.status === 'fail')
        .slice(0, 4).map(({ requirement, location, expected }) => ({ requirement, location, expected })),
    }))
    return {
      feedback: '隔离交付检查发现以下草稿未满足要求。新副本继承项目文件，前一副本的 /tmp 输出引用已失效。'
        + '你有一次补写回复，请用 Bash 仅修正所列文件的内容，'
        + '保留文件权限和其他文件。Hub 将重新核对完整副本。\n' + JSON.stringify(feedback),
      executeBash: async (args, signal) => {
        const unavailable = { ok: false as const, error: '补写副本无法执行命令，保留首次封存的草稿。' }
        if (this.workerFailed) return unavailable
        try {
          this.worker ??= await startIsolatedWorker(draft.files, signal)
          return await this.worker.execute('bash', args, signal)
        } catch (cause) {
          signal.throwIfAborted()
          if (cause instanceof IsolatedWorkerCleanupError) throw cause
          this.workerFailed = true
          return unavailable
        }
      },
      confirmBatch: () => { this.batchSucceeded = true },
    }
  }

  async select(draft: IsolatedSnapshot): Promise<IsolatedSnapshot> {
    if (!this.worker || !this.batchSucceeded) return draft
    try {
      const candidate = await this.worker.seal(this.signal)
      if (!onlyTargetContentsChanged(draft, candidate, this.targets)) return draft
      const checks = checkIsolatedFileDelivery(this.source, candidate, this.plan, this.signal)
      if (!checks.every(check => check.status === (this.targets.has(check.path) ? 'pass' : this.otherStatuses.get(check.path)))) return draft
      this.outcome = '已重新核对并采用补写后的草稿。'
      return candidate
    } catch (cause) {
      this.signal.throwIfAborted()
      if (cause instanceof IsolatedWorkerCleanupError) throw cause
      return draft
    }
  }

  async close(): Promise<void> {
    await this.worker?.close()
  }
}
