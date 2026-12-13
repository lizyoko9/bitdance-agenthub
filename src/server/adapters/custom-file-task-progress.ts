import path from 'node:path'

import type { FileDeliveryPlan } from '@/server/file-delivery-plan'
import { IS_WINDOWS } from '@/server/platform'
import { toVerificationCommandResult } from '@/server/supervisor-command-result'
import type { ToolResult } from '@/server/tools/types'

const MAX_NOTE_BYTES = 2048

export class CustomFileTaskProgress {
  private readonly tools = { succeeded: 0, failed: 0, denied: 0 }
  private readonly written = new Set<string>()

  constructor(
    private readonly plan: FileDeliveryPlan,
    private readonly workspacePath: string,
    private readonly isolated: boolean,
  ) {}

  recordDenial(): void {
    this.tools.denied++
  }

  observe(name: string, result: ToolResult): void {
    if (!result.ok || result.isError || (name === 'bash' &&
      !toVerificationCommandResult(result, { command: '' }, false).ok)) {
      this.tools.failed++
      return
    }
    this.tools.succeeded++
    const { value } = result
    if (name !== 'fs_write' || !value || typeof value !== 'object' ||
        !('applied' in value) || (value.applied !== 'auto' && value.applied !== 'review') ||
        !('absolutePath' in value) || typeof value.absolutePath !== 'string') return

    // The isolated worker always uses POSIX paths, even on a Windows host.
    const paths = this.isolated ? path.posix : path
    if (!paths.isAbsolute(value.absolutePath)) return
    const key = (absolute: string) => IS_WINDOWS && !this.isolated ? absolute.toLowerCase() : absolute
    const observed = key(paths.resolve(value.absolutePath))
    for (const target of this.plan.targets) {
      if (key(paths.resolve(this.workspacePath, target.path)) === observed) this.written.add(target.path)
    }
  }

  message() {
    const targets = this.plan.targets.map(({ path, format }) => ({
      path, format, fsWriteObserved: this.written.has(path) || undefined,
    }))
    const pending = this.plan.requirements.filter(item => item.kind !== 'unsupported')
      .map(item => ({ ...item, requirement: undefined }))
    const unsupported = this.plan.requirements.length - pending.length
    let omitted = 0
    while (true) {
      const details = JSON.stringify({
        intent: this.plan.intent, tools: { ...this.tools, denied: this.tools.denied || undefined },
        targets, pending, unsupported, omitted: omitted || undefined,
      }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
      const message = {
        role: 'user' as const,
        content: '<file_task_progress>\nHub status only. Original request governs. All targets and requirements await verification.\n'
          + details + '\n</file_task_progress>',
      }
      // Include the wire envelope and separator. Only omit whole records.
      if (Buffer.byteLength(JSON.stringify(message)) + 1 <= MAX_NOTE_BYTES) return message
      if (!pending.pop() && !targets.pop()) return
      omitted++
    }
  }
}
