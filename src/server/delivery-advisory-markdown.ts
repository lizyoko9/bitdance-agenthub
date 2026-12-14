interface MarkdownCollection {
  heading: string
  key: string
  value: string
  signed: boolean
  expected: ReadonlyMap<string, number>
  ignoredKeys: ReadonlySet<string>
}

type Result = { status: 'pass' | 'fail' | 'unverified'; reason?: string; line?: number }
type Row = { text: string; line: number }

function section(text: string, heading: string, step: () => void): { rows: Row[]; line: number } | Result {
  const rows: Row[] = []
  let line = 0
  let active = false
  let fence: string | undefined
  for (const [index, raw] of text.split(/\r\n?|\n/u).entries()) {
    step()
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(raw)
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined
      continue
    }
    if (marker) {
      fence = marker[1]
      continue
    }
    const atx = /^ {0,3}#{1,6}(?:[ \t]+(.*)|$)/u.exec(raw)
    if (atx) {
      active = (atx[1] ?? '').trimEnd().replace(/(?:^|[ \t])#+$/u, '').trim() === heading
      if (active && line) return { status: 'unverified', reason: '同名小节不唯一。', line: index + 1 }
      if (active) line = index + 1
    } else if (active && !/^(?: {4}| *\t| {0,3}>)/u.test(raw)) {
      rows.push({ text: raw.trim(), line: index + 1 })
    }
  }
  return line ? { rows, line } : { status: 'fail', reason: '缺少指定小节。' }
}

const decimal = /^[+−-]?\d+(?:\.\d+)?$/u
const unquote = (text: string) => text.trim().replace(/^`([^`]+)`$/u, '$1')
const cells = (text: string) => text.replace(/^\||\|$/gu, '').split('|').map(unquote)

// Keep digits in identifiers separate from measurements. Prefer an explicitly labelled field.
function measurement(body: string, field: string): string | undefined {
  if (/\d,\d/u.test(body)) return
  const parts = body.replace(/\.$/u, '').split(/[\s，,;；:：=。()（）]+/u).map(unquote)
  const numbers = parts.filter(part => decimal.test(part))
  const labelled = parts.filter((part, index) => decimal.test(part) && parts[index - 1]?.toLowerCase() === field)
  if (numbers.filter(number => /^[+−-]/u.test(number)).length > 1) return
  if (labelled.length) return labelled.length === 1 ? labelled[0] : undefined
  if (numbers.length === 1 && parts[0] === numbers[0]) return numbers[0]
}

export function checkMarkdownCollection(text: string, options: MarkdownCollection, step: () => void): Result {
  const { expected, ignoredKeys, signed } = options
  if (!expected.size && !ignoredKeys.size) return { status: 'unverified', reason: '没有可核对的来源记录。' }
  const scope = section(text, options.heading, step)
  if ('status' in scope) return scope
  const seen = new Set<string>()
  const prose: Row[] = []
  const keyField = options.key.toLowerCase()
  const valueField = options.value.toLowerCase()
  let table: { key: number; value: number; width: number } | undefined
  let uncertain: number | undefined
  for (let index = 0; index < scope.rows.length; index++) {
    const { text, line } = scope.rows[index]
    if (!text) { table = undefined; continue }
    let key: string
    let token: string | undefined
    if (text.includes('|')) {
      const row = cells(text)
      if (!table) {
        const next = scope.rows[index + 1]
        const divider = next && cells(next.text)
        const headers = row.map(column => column.toLowerCase())
        const k = headers.indexOf(keyField)
        let v = headers.indexOf(valueField)
        if (v < 0 && headers.length === 2) v = 1 - k
        if (k < 0 || v < 0 || k === v || new Set(headers).size !== headers.length ||
          !next || next.line !== line + 1 || divider.length !== headers.length ||
          !divider.every(cell => /^:?-{3,}:?$/u.test(cell))) {
          uncertain ??= line
          continue
        }
        table = { key: k, value: v, width: headers.length }
        index++
        continue
      }
      if (row.length !== table.width) { uncertain ??= line; continue }
      key = row[table.key]
      token = row[table.value]
    } else {
      table = undefined
      const entry = text.replace(/^(?:[-*+]|\d+[.)])\s+/u, '')
      const explicit = /^([^\s：:=]+)\s*[：:=]\s*(.*)$/u.exec(entry)
      const pair = explicit ?? /^(\S+)\s+([+−-]?\d.*)$/u.exec(entry)
      if (!pair) { prose.push({ text, line }); continue }
      key = unquote(pair[1])
      if (!explicit && entry === text && !expected.has(key) && !ignoredKeys.has(key)) continue
      token = measurement(pair[2], valueField)
      if (!token && !expected.has(key) && entry === text) continue
    }
    step()
    if (!key || !token || !decimal.test(token)) { uncertain ??= line; continue }
    const value = Number(token.replace('−', '-'))
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      uncertain ??= line
      continue
    }
    if (seen.has(key)) return { status: 'fail', reason: '小节内的记录键重复。', line }
    seen.add(key)
    if (ignoredKeys.has(key) && value === 0) continue
    if (!expected.has(key)) return { status: 'fail', reason: '小节内有未匹配的记录。', line }
    if (expected.get(key) !== value || (signed && value > 0 && !token.startsWith('+'))) {
      return { status: 'fail', reason: '小节内的数值或符号与要求不符。', line }
    }
  }
  if (uncertain) return { status: 'unverified', reason: '无法唯一识别小节内的记录或数值。', line: uncertain }
  for (const key of expected.keys()) {
    step()
    if (seen.has(key)) continue
    const mention = prose.find(row => row.text.includes(key))
    if (mention) return { status: 'unverified', reason: '记录仅见于说明文字，无法确定对应数值。', line: mention.line }
    return { status: 'fail', reason: '小节内缺少要求列出的记录。', line: scope.line }
  }
  return { status: 'pass', line: scope.line }
}
