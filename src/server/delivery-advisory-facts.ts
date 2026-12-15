interface Fact {
  requirementId: string
  quote: string
  values: Record<string, string | number>
}

type Verification = { ok: true; complete: boolean } | { ok: false; reason: string }

function declaredCount(text: string): number | undefined {
  const english = /^(?:exactly\s+|all\s+|total(?:\s+of)?\s+)?(\d+)\s+(?:records?|items?|entries|rows?)\s*[:：]/iu.exec(text)
  if (english) return Number(english[1])
  const chinese = /^(?:本轮|本次)?(?:共计|共有|总计|共|完成|包含|核对)?\s*(\d+|[零一二两三四五六七八九十]+)\s*(?:条|项|行|个)/u.exec(text)
  if (!chinese || !/[:：]/u.test(text)) return
  const number = chinese[1].replace('两', '二')
  if (/^\d+$/u.test(number)) return Number(number)
  const digit = (ch: string) => '零一二三四五六七八九'.indexOf(ch)
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(number)) {
    const [tens, ones] = number.split('十')
    return (tens ? digit(tens) : 1) * 10 + digit(ones)
  }
  return number.length === 1 ? digit(number) : undefined
}

// Keep signs, fractions and identifiers intact. A substring is not evidence for a value.
function tokens(text: string) {
  return text.replace(/[`"'“”]/gu, ' ').match(/[+−-]?\w+(?:[./-]\w+)*|\p{Script=Han}+|\S/gu) ?? []
}

function fieldLabels(constraint: string, fields: Set<string>, step: () => void) {
  const words = tokens(constraint)
  const declared = new Set(words)
  const labels = new Map<string, string>()
  for (const field of fields) {
    step()
    if (!declared.has(field)) return
    labels.set(field, field)
  }
  for (let i = 0; i < words.length - 3; i++) {
    step()
    const field = words[i]
    if (!fields.has(field) || !['(', '（'].includes(words[i + 1]) || ![')', '）'].includes(words[i + 3])) continue
    const label = words[i + 2]
    if (labels.has(label) && labels.get(label) !== field) return
    labels.set(label, field)
  }
  return labels
}

function matches(value: string | number, token: string | undefined, isKey = false) {
  if (!token) return false
  const numeric = token.replace('−', '-')
  if (typeof value === 'string') return token === value && (isKey || !Number.isFinite(Number(numeric)))
  if (!/^[+-]?\d+(?:\.\d+)?$/u.test(numeric) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return false
  const decimal = numeric.replace(/^\+/u, '').replace(/(\.\d*?[1-9])0+$/u, '$1').replace(/\.0+$/u, '')
  return String(value) === decimal
}

function recordMatches(record: string, fact: Fact, key: string, labels: Map<string, string>, step: () => void) {
  const words = tokens(record).filter(word => ![':', '：', '=', '、'].includes(word))
  let i = 0
  if (labels.get(words[i]) === key && !matches(fact.values[key], words[i], true)) i++
  if (!matches(fact.values[key], words[i++], true)) return false
  const seen = new Set([key])
  while (i < words.length) {
    step()
    if (words[i] === ',' || words[i] === '，') i++
    const field = labels.get(words[i++])
    if (!field || seen.has(field) || !Object.hasOwn(fact.values, field)) return false
    seen.add(field)
    const value = fact.values[field]
    if (!matches(value, words[i++])) return false
    // Allow a unit after a numeric measurement only at a field boundary.
    if (typeof value === 'number' && words[i] && /^(?:件|个|行|台|项|人|元|个数|秒|分钟|小时|天|ms|s|kg|g|units?)$/iu.test(words[i]) &&
      (i + 1 === words.length || /^(?:,|，)$/u.test(words[i + 1]))) i++
  }
  return seen.size === Object.keys(fact.values).length
}

export function verifyFactSet(
  facts: readonly Fact[], key: string, constraint: string, lines: ReadonlyMap<string, string>, step: () => void,
): Verification {
  const fields = new Set(facts.flatMap(fact => Object.keys(fact.values)))
  const labels = fieldLabels(constraint, fields, step)
  if (!facts.length || !labels) return { ok: false, reason: '缺少明确的来源字段映射。' }
  const keys = new Set<string>()
  const counts = new Set<number>()
  const records = new Map<string, Set<string>>()
  for (const fact of facts) {
    step()
    const value = fact.values[key]
    if (!Object.hasOwn(fact.values, key) || keys.has(String(value)) ||
      (typeof value === 'number' && !Number.isSafeInteger(value))) return { ok: false, reason: '来源记录的键缺失、重复或格式无效。' }
    keys.add(String(value))
    const line = lines.get(fact.requirementId)
    if (!line) return { ok: false, reason: '缺少来源记录对应的行。' }
    if (!records.has(fact.requirementId)) {
      const header = lines.get('line' + (Number(fact.requirementId.slice(4)) - 1))?.trim()
      const count = declaredCount(line.trim())
      if (header && /[:：]$/u.test(header)) {
        const total = declaredCount(header)
        if (total !== undefined) counts.add(total)
      }
      if (count !== undefined) counts.add(count)
      const body = count === undefined ? line : line.replace(/^[^：:]+[：:]/u, '')
      const items = new Set<string>()
      for (const item of body.split(/[。；;]|\.(?=\s|$)/u)) {
        step()
        const record = item.trim().replace(/^[-*+]\s+/u, '')
        if (!record) continue
        if (items.has(record)) return { ok: false, reason: '来源中存在重复记录。' }
        items.add(record)
      }
      records.set(fact.requirementId, items)
    }
    const entries = records.get(fact.requirementId)!
    let quote = fact.quote.trim().replace(/[。；;.]$/u, '').trim().replace(/^[-*+]\s+/u, '')
    // A cited whole line is usable only when its declared total and all record boundaries are verifiable.
    if (fact.quote.trim() === line.trim() && declaredCount(line.trim()) !== undefined) {
      const matches = [...entries].filter(record => {
        step()
        return recordMatches(record, fact, key, labels, step)
      })
      if (matches.length !== 1) return { ok: false, reason: '无法在来源整行中唯一定位该记录。' }
      quote = matches[0]
    }
    if (!entries.delete(quote) || !recordMatches(quote, fact, key, labels, step)) {
      return { ok: false, reason: '来源摘录无法核实同一条记录的键、字段及数值。' }
    }
  }
  if (counts.size) {
    if (counts.size !== 1 || !counts.has(keys.size) || [...records.values()].some(items => items.size)) {
      return { ok: false, reason: '提取的记录数与来源明确给出的数量不符。' }
    }
    return { ok: true, complete: true }
  }
  for (const items of records.values()) {
    for (const record of items) {
      step()
      const parts = tokens(record).filter(word => ![':', '：', '='].includes(word))
      if (keys.has(parts[0]) || (labels.get(parts[0]) === key && keys.has(parts[1]))) {
        return { ok: false, reason: '同一键还存在未核实的来源记录。' }
      }
    }
  }
  return { ok: true, complete: false }
}
