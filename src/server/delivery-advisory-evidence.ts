import { z } from 'zod'

import type { AdvisoryEvidence, CollectionRule, DeliveryValidationContext } from './delivery-validation-engine'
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
  const target = (alias: string) => {
    const binding = targets.get(alias)
    const input = context.inputs.find(item => item.alias === alias)
    if (!binding || !input || !cites(lines.get(binding.requirementId) ?? '', input.path, true)) return
    return { input, binding }
  }

  function bind(rule: CollectionRule): CollectionEvidence | undefined {
    const requirement = constraints.get(rule.constraintId)
    const primary = target(rule.input)
    if (!requirement || requirement.requirementId !== rule.requirementId || !cited(requirement) ||
      primary?.input.format !== 'json') return
    const text = requirement.quote
    const line = lines.get(requirement.requirementId)!
    const start = line.indexOf(text)
    // Reject cherry-picked fragments that omit a qualification or a negation.
    if (start && !/[。；;！？!?.]$/u.test(line.slice(0, start).trimEnd())) return
    if (line.slice(start + text.length).trimStart() && !/[。；;！？!?.]$/u.test(text.trimEnd()) &&
      !/^[。；;！？!?.]/u.test(line.slice(start + text.length).trimStart())) return
    // A different target elsewhere on the line cannot supply this collection's field mapping.
    const declarations = text.split(sentenceBreak).filter(part =>
      cites(part, primary.input.path, true) && cites(part, rule.collection) && cites(part, rule.key) && !negated.test(part))
    if (!declarations.length) return
    let mapping = text
    const records: CollectionEvidence['records'] = []
    if (rule.kind === 'unique_by') {
      if (!requiresUniqueKey(text, rule.key)) return
    } else if (rule.kind === 'match_facts') {
      if (new Set(rule.factIds).size !== rule.factIds.length) return
      for (const name of rule.factIds) {
        const record = facts.get(name)
        if (!record || !cited(record) || !Object.hasOwn(record.values, rule.key)) return
        const fields = Object.keys(record.values)
        if (fields.length < 2 || fields.length > 16) return
        records.push(record)
      }
      const fields = new Set(records.flatMap(record => Object.keys(record.values)))
      const matches = declarations.filter(part => [...fields].every(field => cites(part, field)))
      if (matches.length !== 1) return
      mapping = matches[0]
    } else {
      const other = target(rule.otherInput)
      if (!other || other.input.alias === primary.input.alias || !cites(text, other.input.path, true) ||
        !cites(text, rule.value) || rule.value === rule.key) return
      if (other.input.format === 'json') {
        const second = rule.otherCollection
        if (!second || rule.heading || rule.signed || rule.nonzero) return
        if (!declarations.some(clause =>
          cites(clause, other.input.path, true) && cites(clause, rule.value) && cites(clause, second) &&
          !/(?:不一致|不匹配|不相等)/u.test(clause) &&
          /(?:一致|相同|匹配|相等|\b(?:match|same|equal|agree|identical)\b)/iu.test(clause))) return
      } else if (other.input.format === 'markdown') {
        const heading = rule.heading
        if (!heading || rule.otherCollection || !declarations.some(part => cites(part, rule.value))) return
        const clause = text.split(sentenceBreak).find(part =>
          cites(part, other.input.path, true) && supportsDeliveryHeading(part, context.inputs, other.input.path, heading))
        if (!clause || !cites(clause.toLowerCase(), rule.key.toLowerCase()) || !cites(clause, rule.value)) return
        const signed = /(?:带符号|正负号|\bsigned\b|explicit sign)/iu.test(clause)
        const nonzero = /(?:非零|零.{0,12}(?:无需|不必|不列|不展示)|\bnon[- ]?zero\b|omit zeros?)/iu.test(clause)
        if (!!rule.signed !== signed || !!rule.nonzero !== nonzero) return
      } else return
      used.add(other.binding)
    }
    used.add(requirement)
    used.add(primary.binding)
    for (const item of records) used.add(item)
    return { records, constraint: mapping, lines }
  }

  function unused() {
    const total = (data.facts?.length ?? 0) + (data.constraints?.length ?? 0) + (data.deliverables?.length ?? 0)
    return total - used.size
  }
  const quotes = [...facts.values(), ...constraints.values()].map(item => item.quote)
  return { bind, unused, quotes, covered: () => new Set([...used].map(item => item.requirementId)) }
}
