import type { DispatchPlanItem, DispatchTaskEndStatus, TaskResultReport } from '@/shared/types'

export function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function xmlAttr(s: string): string {
  return `"${escapeXml(s).replace(/"/g, '&quot;')}"`
}

// The review endpoint accepts at most 4000 characters per revision. Retain whole
// recent revisions, including the latest one, without growing with the review loop.
export class DispatchRevisions {
  private readonly entries: string[] = []
  private omitted = 0

  add(feedback: string): void {
    this.entries.push(feedback)
    while (this.entries.length > 8 || this.entries.join('').length > 8000) {
      this.entries.shift()
      this.omitted++
    }
  }

  accept(draft: DispatchRevisions): void {
    this.omitted += draft.omitted
    for (const text of draft.entries) this.add(text)
  }

  feedback(): string[] {
    return [...this.entries]
  }

  render(kind: 'approved' | 'draft'): string {
    if (!this.entries.length && !this.omitted) return ''
    return [
      `<${kind}_revisions>`,
      kind === 'approved'
        ? 'Use the latest applicable revision when it changes an earlier request. The approved plan limits your assignment.'
        : 'Earlier feedback on the proposed plan, still awaiting approval.',
      this.omitted && `  <omitted count="${this.omitted}" />`,
      ...this.entries.map(text => `  <revision>${escapeXml(text)}</revision>`),
      `</${kind}_revisions>`,
    ].filter(Boolean).join('\n')
  }
}

export type CommandCheck = 'succeeded' | 'failed' | 'pending'

const MAX_PROGRESS_BYTES = 8192

interface ProgressResult {
  status: DispatchTaskEndStatus
  taskReport?: TaskResultReport
  /** Supervisor results in the order of this approved task's requiredCommands. */
  commandChecks?: readonly CommandCheck[]
}

function label(text: string): string {
  if (text.length <= 512) return text
  return text.slice(0, 512).replace(/[\uD800-\uDBFF]$/, '') + '…[omitted]'
}

function* progressItems(task: DispatchPlanItem, result: ProgressResult, gates: boolean) {
  for (const [i, required] of (task.requiredCommands ?? []).entries()) {
    const status = gates ? result.commandChecks?.[i] ?? 'pending' : 'disabled'
    yield `    <command cwd=${xmlAttr(label(required.cwd ?? '.'))} status="${status}">${escapeXml(label(required.command))}</command>`
  }
  const claims = new Map<string, boolean>()
  for (const item of result.taskReport?.acceptanceResults ?? []) {
    const key = item.criterion.trim()
    claims.set(key, item.passed && claims.get(key) !== false)
  }
  for (const criterion of task.acceptanceCriteria ?? []) {
    const passed = claims.get(criterion.trim())
    const status = passed === undefined ? 'pending' : passed ? 'reported_pass' : 'reported_fail'
    yield `    <criterion status="${status}">${escapeXml(label(criterion))}</criterion>`
  }
}

export function renderTaskProgress(
  plan: readonly DispatchPlanItem[],
  results: ReadonlyMap<string, ProgressResult>,
  gates: boolean,
): string {
  const lines = ['<task_progress>',
    'Only command outcomes are supervisor observations. Criteria are child reports. Respect the task status.']
  const end = '  </task>'
  const footer = '</task_progress>'
  const omitted = '  <omitted />'
  let remaining = MAX_PROGRESS_BYTES - Buffer.byteLength([...lines, omitted, footer].join('\n'))
  // Prioritize unresolved work. Stop only between complete XML records.
  const ordered = [...plan].sort((a, b) =>
    Number(results.get(a.id)?.status === 'complete') - Number(results.get(b.id)?.status === 'complete'))
  for (const task of ordered) {
    const result = results.get(task.id)
    if (!result) continue
    const start = `  <task id=${xmlAttr(label(task.id))} status="${result.status}" gates="${gates ? 'on' : 'off'}">`
    remaining -= Buffer.byteLength(start) + end.length + 2
    if (remaining < 0) break
    lines.push(start)
    for (const item of progressItems(task, result, gates)) {
      remaining -= Buffer.byteLength(item) + 1
      if (remaining < 0) break
      lines.push(item)
    }
    lines.push(end)
    if (remaining < 0) break
  }
  if (remaining < 0) lines.push(omitted)
  lines.push(footer)
  return lines.join('\n')
}
