export interface FileDeliveryTarget {
  path: string
  format: 'json' | 'markdown' | 'text'
}

export type FileDeliveryCheckStatus = 'pass' | 'fail' | 'unverified'

export interface FileDeliveryEvidence {
  intent: 'create' | 'update' | 'verify'
  change: 'created' | 'changed' | 'unchanged' | 'unverified' | 'not_required'
  write: 'verified' | 'unverified' | 'not_required'
  beforeSha256?: string
}

export interface FileDeliveryRequirementCheck {
  requirement: string
  status: FileDeliveryCheckStatus
  location?: string
  expected?: string
  observed?: string
  reason?: string
}

export interface FileDeliveryCheck extends FileDeliveryTarget {
  status: FileDeliveryCheckStatus
  sha256?: string
  reason?: string
  evidence?: FileDeliveryEvidence
  formatStatus?: FileDeliveryCheckStatus
  requirements?: FileDeliveryRequirementCheck[]
}

export interface FileDeliveryAdvisory {
  origin: 'user' | 'agent'
  sourcePath?: string
  sourceSha256?: string
  generatorRunId?: string
  modelId?: string
  status: FileDeliveryCheckStatus
  reason?: string
  checks: {
    line?: number
    title: string
    status: FileDeliveryCheckStatus
    location?: string
    reason?: string
    ruleId?: string
  }[]
}

const ADVISORY_LABELS = { pass: '通过', fail: '失败', unverified: '未验证' }
export const BASIC_FILE_STATUSES = { pass: '基础检查通过', fail: '基础检查失败', unverified: '基础要求未验证' }

export function summarizeFileDeliveryAdvisory(advisory: FileDeliveryAdvisory) {
  const counts = { pass: 0, fail: 0, unverified: 0 }
  const rows = advisory.checks.map(({ line, title, status, location, reason, ruleId }) => {
    counts[status]++
    const text = [ADVISORY_LABELS[status], line && `第 ${line} 行`, title, location, reason].filter(Boolean).join(' · ')
    return { status, text, ruleId }
  })
  let status = advisory.status
  if (!rows.length) status = 'unverified'
  else if (counts.fail) status = 'fail'
  else if (counts.unverified && status === 'pass') status = 'unverified'
  const summary = rows.length
    ? `通过 ${counts.pass} 项 · 失败 ${counts.fail} 项 · 未验证 ${counts.unverified} 项`
    : '未验证'
  const source = [advisory.origin === 'user' ? '用户指定的来源' : 'Agent 指令中的来源', advisory.sourcePath]
    .filter(Boolean).join(' · ')
  return { status, summary, source, rows, counts }
}

// Mobile and exported messages parse Markdown. A generated rule title must remain literal text.
function inlineCode(text: string): string {
  const fence = '`'.repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)))
  return `${fence} ${text.replace(/[\r\n]+/g, ' ')} ${fence}`
}

export function fileDeliveryAdvisoryMarkdown(advisory: FileDeliveryAdvisory, includeProvenance = false): string {
  const { summary, source, rows } = summarizeFileDeliveryAdvisory(advisory)
  const provenance = includeProvenance
    ? [advisory.sourceSha256 && `SHA-256 ${advisory.sourceSha256}`, advisory.modelId, advisory.generatorRunId]
    : []
  return [
    `辅助检查 · ${summary}`,
    inlineCode([source, ...provenance].filter(Boolean).join(' · ')),
    ...(advisory.reason ? [inlineCode(advisory.reason)] : []),
    ...rows.map(({ text, ruleId }) => '- ' + inlineCode(includeProvenance && ruleId ? `${ruleId} · ${text}` : text)),
  ].join('  \n')
}
