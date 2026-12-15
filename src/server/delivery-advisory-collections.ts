import type { CollectionEvidence } from './delivery-advisory-evidence'
import { verifyFactSet } from './delivery-advisory-facts'
import { checkMarkdownCollection } from './delivery-advisory-markdown'
import type { BoundCollectionCheck, CollectionIntent, CollectionRule } from './delivery-validation-engine'

type Outcome = ReturnType<BoundCollectionCheck['run']>
type Read = Parameters<BoundCollectionCheck['run']>[0]
type Entry = { row: Record<string, unknown>; at: string }
type Index = { entries: Map<string | number, Entry>; at: string }
const fail = (location: string, reason: string): Outcome => ({ status: 'fail', location, reason })
const unsure = (reason: string, location?: string): Outcome => ({ status: 'unverified', location, reason })
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const keyValue = (value: unknown): value is string | number =>
  typeof value === 'string' ? !!value.trim() : typeof value === 'number' && Number.isSafeInteger(value)
const comparableNumber = (value: number) =>
  Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))

function indexRows(read: Read, input: string, collection: string, key: string, step: () => void): Index | Outcome {
  const { value, location } = read(input)
  const at = `${location}.${collection}`
  if (!record(value) || !Object.hasOwn(value, collection) || !Array.isArray(value[collection])) {
    return fail(at, '需要包含指定数组的 JSON 对象。')
  }
  const entries: Index['entries'] = new Map()
  for (const [i, row] of value[collection].entries()) {
    step()
    const item = `${at}[${i}]`
    if (record(row) && typeof row[key] === 'number' && !comparableNumber(row[key])) {
      return unsure('无法可靠区分超出精度范围的数字键。', `${item}.${key}`)
    }
    if (!record(row) || !Object.hasOwn(row, key) || !keyValue(row[key])) {
      return fail(`${item}.${key}`, '记录缺少非空字符串或整数键。')
    }
    if (entries.has(row[key])) return fail(`${item}.${key}`, '记录键重复。')
    entries.set(row[key], { row, at: item })
  }
  return { entries, at }
}

function compareJson(left: Index, right: Index, field: string, step: () => void): Outcome {
  if (left.entries.size !== right.entries.size) return fail(right.at, '两个集合的记录数不一致。')
  if (!left.entries.size) return unsure('没有可核对的记录。', left.at)
  for (const [key, entry] of left.entries) {
    step()
    const other = right.entries.get(key)
    if (!other) return fail(right.at, '缺少对应键的记录。')
    for (const { row, at } of [entry, other]) {
      if (!Object.hasOwn(row, field)) return fail(`${at}.${field}`, '记录缺少比对字段。')
      const value = row[field]
      if ((value !== null && typeof value === 'object') || (typeof value === 'number' && !comparableNumber(value))) {
        return unsure('字段不是标量或超出数值精度范围。', `${at}.${field}`)
      }
    }
    if (entry.row[field] !== other.row[field]) return fail(`${other.at}.${field}`, '同一键对应的字段值不一致。')
  }
  return { status: 'pass', location: right.at }
}

function compareMarkdown(
  left: Index, rule: Extract<CollectionRule, { kind: 'match_collection' }>, read: Read, step: () => void,
): Outcome {
  const { value: text, location } = read(rule.otherInput)
  if (typeof text !== 'string' || !rule.heading) return unsure('缺少指定的 Markdown 小节。')
  const expected = new Map<string, number>()
  const ignoredKeys = new Set<string>()
  for (const [key, { row, at }] of left.entries) {
    step()
    const name = String(key)
    if (expected.has(name) || ignoredKeys.has(name)) return unsure('不同类型的键在文本中无法区分。', at)
    if (!Object.hasOwn(row, rule.value)) return fail(`${at}.${rule.value}`, '记录缺少比对字段。')
    const amount = row[rule.value]
    if (typeof amount !== 'number' || !comparableNumber(amount)) return unsure('字段不是数字或超出数值精度范围。', at)
    if (rule.nonzero && amount === 0) ignoredKeys.add(name)
    else expected.set(name, amount)
  }
  const { status, reason, line } = checkMarkdownCollection(text, {
    heading: rule.heading, key: rule.key, value: rule.value, signed: rule.signed === true, expected, ignoredKeys,
  }, step)
  return { status, reason, location: line ? `${location} → L${line}` : location }
}

function evaluateCollection(rule: CollectionRule, evidence: CollectionEvidence, read: Read, step: () => void): Outcome {
  const { records, constraint, lines } = evidence
  // Unsupported source mappings must never produce a failure against the deliverable.
  const verified = rule.kind === 'match_facts' || records.length > 0
    ? verifyFactSet(records, rule.key, constraint, lines, step) : undefined
  if (verified && !verified.ok) return unsure(verified.reason)
  if (rule.kind === 'match_collection' && verified && !verified.complete) return unsure('无法核实跨文件规则的事实引用。')
  const left = indexRows(read, rule.input, rule.collection, rule.key, step)
  if ('status' in left) return left
  if (rule.kind === 'match_collection') {
    if (rule.heading) return compareMarkdown(left, rule, read, step)
    if (!rule.otherCollection) return unsure('未指定对照集合。')
    const right = indexRows(read, rule.otherInput, rule.otherCollection, rule.key, step)
    return 'status' in right ? right : compareJson(left, right, rule.value, step)
  }
  if (verified) {
    if (verified.complete && left.entries.size !== records.length) return fail(left.at, '记录数与来源总数不一致。')
    for (const { values, requirementId } of records) {
      const entry = left.entries.get(values[rule.key])
      const line = requirementId.slice(4)
      if (!entry) return fail(left.at, `未找到来源第 ${line} 行的记录。`)
      for (const [field, value] of Object.entries(values)) {
        step()
        if (!Object.hasOwn(entry.row, field) || entry.row[field] !== value) {
          return fail(`${entry.at}.${field}`, `字段与来源第 ${line} 行不一致。`)
        }
      }
    }
    if (!verified.complete) return unsure('已核对提取的记录，来源缺少可确认的总数。', left.at)
  }
  return left.entries.size ? { status: 'pass', location: left.at } : unsure('没有可核对的记录。', left.at)
}

export function collectionCheck(
  intent: CollectionIntent, bound?: { rule: CollectionRule; evidence: CollectionEvidence },
): BoundCollectionCheck {
  return {
    kind: 'collection', id: intent.id, requirementId: bound?.rule.requirementId ?? intent.requirementId ?? '', title: intent.title,
    run: (read, step) => bound ? evaluateCollection(bound.rule, bound.evidence, read, step)
      : unsure('无法唯一核实来源、约束或交付目标。'),
  }
}
