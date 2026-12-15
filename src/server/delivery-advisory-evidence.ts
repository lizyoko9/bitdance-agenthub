import { z } from 'zod'

import {
  collectionSchema, type AdvisoryEvidence, type CollectionIntent, type CollectionRule, type DeliveryValidationContext,
} from './delivery-validation-engine'
import { supportsDeliveryHeading } from './file-delivery-plan'

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const excerpt = { id, requirementId: id, quote: z.string().min(1).max(4096) }
const fact = z.strictObject({
  ...excerpt,
  values: z.record(z.string().regex(/^[\p{L}\p{N}_-]{1,128}$/u), z.union([z.string().min(1).max(256), z.number()])),
})
const constraint = z.strictObject(excerpt)
const deliverable = z.strictObject({ input: id, requirementId: id })
export interface CollectionEvidence {
  records: z.infer<typeof fact>[]
  constraint: string
  lines: ReadonlyMap<string, string>
}

function cites(text: string, token: string, path = false): boolean {
  const boundary = path ? /[a-zA-Z0-9_./\\-]/u : /[a-zA-Z0-9_-]/u
  for (let at = text.indexOf(token); at !== -1; at = text.indexOf(token, at + 1)) {
    const tail = text.slice(at + token.length)
    if (!boundary.test(text[at - 1] ?? '') &&
      (!boundary.test(tail[0] ?? '') || (path && /^\.(?:\s|$)/u.test(tail)))) return true
  }
  return false
}

function indexUnique<T>(items: unknown[], schema: z.ZodType<T>, key: 'id' | 'input') {
  const entries = new Map<string, T>()
  const seen = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object' || !Object.hasOwn(item, key)) continue
    const name = (item as Record<string, unknown>)[key]
    if (typeof name !== 'string') continue
    if (seen.has(name)) {
      entries.delete(name)
      continue
    }
    seen.add(name)
    const parsed = schema.safeParse(item)
    if (parsed.success) entries.set(name, parsed.data)
  }
  return entries
}

const sentenceBreak = /[。；;！？!?]|\.(?=\s|$)/u
const negated = /(?:不必|不要|无需|不要求|不需要|不包含|不得包含|不应包含|\b(?:never|not|optional|without)\b)/iu

function requiresUniqueKey(text: string, key: string) {
  return text.split(sentenceBreak).some(sentence => {
    if (!cites(sentence, key) || negated.test(sentence)) return false
    const words = sentence.replace(/[`"'“”]/gu, '').replace(/\s+/gu, ' ')
    const at = words.indexOf(key)
    return /(?:\bunique|\bdistinct) $/iu.test(words.slice(0, at)) ||
      /^(?:\s*(?:必须|应当|应|须|要|保持)?\s*(?:唯一|不(?:得|能)重复|去重)| (?:must be |should be |is |are )?(?:unique|distinct)\b)/iu.test(words.slice(at + key.length))
  })
}

type Citation = z.infer<typeof constraint>
type Comparison = Extract<CollectionIntent, { kind: 'match_collection' }>

function markdownScope(rule: Comparison, clauses: string[], context: DeliveryValidationContext, path: string) {
  const matches = clauses.filter(part => cites(part, path, true) &&
    cites(part.toLowerCase(), rule.key.toLowerCase()) && cites(part, rule.value))
  if (matches.length !== 1) return
  const [clause] = matches
  if (negated.test(clause.replace(/零.{0,12}(?:无需|不必)(?:列入|列出|展示|显示)/u, ''))) return
  const labels = [...clause.matchAll(/在\s*(.{1,184}?)\s*(?:小节|章节)/gu)]
  if (labels.length > 1) return
  const heading = rule.heading ?? labels[0]?.[1].replace(/^[「“"'`]|[」”"'`]$/gu, '')
  if (!heading || !supportsDeliveryHeading(clause, context.inputs, path, heading)) return
  const signed = /(?:带符号|正负号|\bsigned\b|explicit sign)/iu.test(clause)
  const nonzero = /(?:非零|零.{0,12}(?:无需|不必|不列|不展示)|\bnon[- ]?zero\b|omit zeros?)/iu.test(clause)
  if ((rule.signed !== undefined && rule.signed !== signed) || (rule.nonzero !== undefined && rule.nonzero !== nonzero)) return
  return { heading, signed, nonzero }
}

// With two JSON files, field names elsewhere in the sentence do not establish file roles.
function namesArray(text: string, path: string, array: string, context: DeliveryValidationContext) {
  if (!cites(text, path, true) || text.indexOf(path) !== text.lastIndexOf(path)) return false
  const suffix = text.slice(text.indexOf(path) + path.length)
  const next = context.inputs.map(item => suffix.indexOf(item.path)).filter(index => index >= 0)
  return cites(suffix.slice(0, Math.min(suffix.length, ...next)), array)
}

export function bindAdvisoryEvidence(data: AdvisoryEvidence, context: DeliveryValidationContext, background: Set<string>) {
  const lines = new Map(context.requirements.filter(item => !background.has(item.id)).map(item => [item.id, item.quote]))
  const facts = indexUnique(data.facts ?? [], fact, 'id')
  const constraints = indexUnique(data.constraints ?? [], constraint, 'id')
  const targets = indexUnique(data.deliverables ?? [], deliverable, 'input')
  const used = new Set<{ requirementId: string }>()
  const cited = (item: { requirementId: string; quote: string }) => {
    const line = lines.get(item.requirementId)
    return !!line && !!item.quote.trim() && line.indexOf(item.quote) >= 0 && line.indexOf(item.quote) === line.lastIndexOf(item.quote)
  }
  const inputs = context.inputs

  function candidate(rule: CollectionIntent, requirement: Citation, records: CollectionEvidence['records']) {
    if (rule.constraintId && rule.constraintId !== requirement.id) return
    if (rule.requirementId && rule.requirementId !== requirement.requirementId &&
      !(rule.kind === 'match_facts' && !rule.constraintId && records.some(f => f.requirementId === rule.requirementId))) return
    if (!cited(requirement)) return
    const text = requirement.quote
    const line = lines.get(requirement.requirementId)!
    const start = line.indexOf(text)
    // Reject cherry-picked fragments that omit a qualification or a negation.
    if (start && !/[。；;！？!?.]$/u.test(line.slice(0, start).trimEnd())) return
    if (line.slice(start + text.length).trimStart() && !/[。；;！？!?.]$/u.test(text.trimEnd()) &&
      !/^[。；;！？!?.]/u.test(line.slice(start + text.length).trimStart())) return
    const clauses = text.split(sentenceBreak)
    const declarations = clauses.filter(part =>
      cites(part, rule.collection) && cites(part, rule.key) && !negated.test(part))
    const second = rule.kind === 'match_collection' ? rule.otherCollection : undefined
    const sameArray = second === rule.collection
    const primary = inputs.filter(input => input.format === 'json' && declarations.some(part =>
      second && !sameArray ? namesArray(part, input.path, rule.collection, context) : cites(part, input.path, true)))
    if (sameArray && primary.length === 2) {
      // The comparison is symmetric when both JSON files declare the same array name.
      if (rule.input === primary[1].alias || (rule.kind === 'match_collection' && rule.otherInput === primary[0].alias)) {
        primary.reverse()
      }
      primary.pop()
    }
    if (primary.length !== 1) return
    const input = primary[0].alias
    const scope = declarations.filter(part => cites(part, primary[0].path, true))
    const base = { id: rule.id, title: rule.title, constraintId: requirement.id, requirementId: requirement.requirementId,
      input, collection: rule.collection, key: rule.key }
    let mapping = text
    if (records.length) {
      const fields = new Set(records.flatMap(record => Object.keys(record.values)))
      const matches = scope.filter(part => [...fields].every(field => cites(part, field)))
      if (matches.length !== 1) return
      mapping = matches[0]
    }

    let resolved: CollectionRule
    if (rule.kind === 'match_collection') {
      if (rule.value === rule.key || !scope.some(part => cites(part, rule.value))) return
      const others = inputs.filter(other => other.alias !== input &&
        (second ? other.format === 'json' && scope.some(part =>
          sameArray ? cites(part, other.path, true) : namesArray(part, other.path, second, context))
          : other.format === 'markdown' && cites(text, other.path, true)))
      if (others.length !== 1) return
      const [other] = others
      const swapped = other.format === 'markdown' && rule.input === other.alias
      if ((rule.input && rule.input !== (swapped ? other.alias : input)) ||
        (rule.otherInput && rule.otherInput !== (swapped ? input : other.alias))) return
      const comparison = { ...base, kind: rule.kind, otherInput: other.alias, value: rule.value }
      if (second) {
        if (rule.heading || rule.signed || rule.nonzero || rule.factIds) return
        if (!scope.some(clause =>
          cites(clause, other.path, true) && cites(clause, rule.value) && cites(clause, second) &&
          !/(?:不一致|不匹配|不相等)/u.test(clause) &&
          /(?:一致|相同|匹配|相等|\b(?:match|same|equal|agree|identical)\b)/iu.test(clause))) return
        resolved = { ...comparison, otherCollection: second }
      } else {
        const options = markdownScope(rule, clauses, context, other.path)
        if (!options) return
        resolved = { ...comparison, ...options }
      }
    } else {
      if (rule.input && rule.input !== input) return
      if (rule.kind === 'unique_by') {
        if (!requiresUniqueKey(text, rule.key)) return
        resolved = { ...base, kind: rule.kind }
      } else {
        resolved = { ...base, kind: rule.kind, factIds: records.map(item => item.id) }
      }
    }
    const parsed = collectionSchema.safeParse(resolved)
    if (parsed.success) return { rule: parsed.data, evidence: { records, constraint: mapping, lines }, requirement }
  }

  function bind(rule: CollectionIntent) {
    const records: CollectionEvidence['records'] = []
    if (rule.kind !== 'unique_by' && (rule.kind === 'match_facts' || rule.factIds)) {
      const ids = rule.factIds ?? [...facts.keys()]
      if (!ids.length || new Set(ids).size !== ids.length) return
      if ((!rule.factIds || rule.kind === 'match_collection') && ids.length !== data.facts?.length) return
      for (const name of ids) {
        const record = facts.get(name)
        if (!record || !cited(record) || !Object.hasOwn(record.values, rule.key)) return
        const fields = Object.keys(record.values)
        if (fields.length < 2 || fields.length > 16) return
        records.push(record)
      }
    }
    let selected: ReturnType<typeof candidate>
    for (const requirement of constraints.values()) {
      const match = candidate(rule, requirement, records)
      if (!match) continue
      if (selected) return
      selected = match
    }
    if (!selected) return
    const aliases = [selected.rule.input]
    if (selected.rule.kind === 'match_collection') aliases.push(selected.rule.otherInput)
    const bindings = []
    if (data.deliverables?.length) {
      for (const alias of aliases) {
        const binding = targets.get(alias)
        const input = inputs.find(entry => entry.alias === alias)
        if (!binding || !input || !cites(lines.get(binding.requirementId) ?? '', input.path, true)) return
        bindings.push(binding)
      }
    }
    for (const item of [selected.requirement, ...bindings]) used.add(item)
    // Agreement between two outputs cannot certify that either matches the source.
    if (rule.kind === 'match_facts') for (const item of records) used.add(item)
    return selected
  }

  function unused() {
    const total = (data.facts?.length ?? 0) + (data.constraints?.length ?? 0) + (data.deliverables?.length ?? 0)
    return total - used.size
  }
  const quotes = [...facts.values(), ...constraints.values()].map(item => item.quote)
  return { bind, unused, quotes, covered: () => new Set([...used].map(item => item.requirementId)) }
}
