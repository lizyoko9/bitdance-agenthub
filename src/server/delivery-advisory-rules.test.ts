import { describe, expect, it } from 'vitest'

import { advisoryGrammar, buildAdvisoryContext, evaluateAdvisoryRules } from './delivery-advisory-rules'
import { evaluateDeliveryDraft, parseDeliveryDraft, type DeliverySnapshot } from './delivery-validation-engine'

const target = { path: 'report.json', format: 'json' } as const
const source = 'Each difference must equal actual minus expected.'
const context = buildAdvisoryContext(source, [target])!
const ready = (text: string): DeliverySnapshot => ({ status: 'ready', text, sha256: 'fixture' })
const rows = { op: 'field', key: 'rows', value: { op: 'input', alias: 'file1' } }
const field = (key: string) => ({ op: 'field', key, value: { op: 'item' } })
const difference = {
  id: 'balance', requirementId: 'line1', title: 'Check row differences', kind: 'function',
  expression: {
    op: 'every', value: rows, predicate: {
      op: 'equals', left: { op: 'add', left: field('expected'), right: field('delta') }, right: field('actual'),
    },
  },
}
const evaluate = (data: unknown, ...rules: unknown[]) =>
  evaluateAdvisoryRules(JSON.stringify({ rules }), context, new Map([[target.path, ready(JSON.stringify(data))]]))

describe('source-based advisory rules', () => {
  it('preserves physical line numbers, blank-line gaps and declared aliases only', () => {
    const excerpt = buildAdvisoryContext('  First  \r\n \r\nSecond\rThird\n', [target, { path: 'other.json', format: 'json' }])!
    expect(excerpt.requirements).toEqual([
      { id: 'line1', quote: '  First  ' }, { id: 'line3', quote: 'Second' }, { id: 'line4', quote: 'Third' },
    ])
    expect(excerpt.inputs).toEqual([{ ...target, alias: 'file1' }, { ...target, path: 'other.json', alias: 'file2' }])
    expect(advisoryGrammar(excerpt)).toContain(JSON.stringify(excerpt.inputs))
    expect(advisoryGrammar(excerpt)).not.toContain('First')
    const report = evaluateAdvisoryRules(JSON.stringify({ rules: [
      { id: 'present', kind: 'presence', requirementId: 'line3', input: 'file2', title: 'Report present' },
      { id: 'ambiguous', kind: 'unverified', requirementId: 'line1', title: 'Check scope', reason: 'Ambiguous' },
    ] }), excerpt, new Map([[target.path, ready('{}')], ['other.json', ready('{}')]]))
    expect(report.status).toBe('unverified')
    expect(report.checks).toMatchObject([
      { line: 3, status: 'pass', location: 'other.json' }, { line: 1, status: 'unverified', reason: 'Ambiguous' },
      { line: 4, status: 'unverified' },
    ])
  })

  it('rejects empty, oversized or ambiguous bindings in full', () => {
    const limit = '测'.repeat(5461) + 'x'
    expect(buildAdvisoryContext(limit, [target])).toBeDefined()
    expect(buildAdvisoryContext(limit + '\n', [target])).toBeUndefined()
    expect(buildAdvisoryContext('\nA\n'.repeat(32), [target])?.requirements).toHaveLength(32)
    expect(buildAdvisoryContext('A\n'.repeat(33), [target])).toBeUndefined()
    expect(buildAdvisoryContext('  \n\t\r', [target])).toBeUndefined()
    expect(buildAdvisoryContext(source, [])).toBeUndefined()
    expect(buildAdvisoryContext(source, [target, target])).toBeUndefined()
    expect(buildAdvisoryContext(source, [{ ...target, path: '../report.json' }])).toBeUndefined()
  })

  it('detects wrong arithmetic at the actual row and leaves missing evidence unverified', () => {
    const correct = { expected: 9, actual: 7, delta: -2 }
    expect(evaluate({ rows: [correct] }, difference).status).toBe('pass')
    expect(evaluate({ rows: [correct, { ...correct, delta: 2 }] }, difference)).toMatchObject({
      status: 'fail', checks: [{ ruleId: 'balance', line: 1, title: difference.title, status: 'fail',
        location: 'report.json → $["rows"][1]["actual"]' }],
    })
    expect(evaluate({ rows: [{}] }, difference).status).toBe('unverified')
    expect(evaluateAdvisoryRules(JSON.stringify({ rules: [difference] }), context, new Map()).status).toBe('unverified')
  })

  it('keeps empty every unverified in advisory checks only, with an independent count failure', () => {
    const formal = parseDeliveryDraft({ rules: [difference] }, context)
    expect(evaluateDeliveryDraft(formal, context, { file1: ready('{"rows":[]}') }).status).toBe('pass')
    const count = { ...difference, id: 'size', title: 'Row count', expression: {
      op: 'equals', left: { op: 'count', value: rows }, right: { op: 'literal', value: 2 },
    } }
    expect(evaluate({ rows: [] }, difference).status).toBe('unverified')
    expect(evaluate({ rows: {} }, difference).status).toBe('unverified')
    expect(evaluate({ rows: [] }, difference, count)).toMatchObject({
      status: 'fail', checks: [{ status: 'unverified' }, { status: 'fail' }],
    })
    const nested = { ...difference, expression: { op: 'every', value: rows,
      predicate: { ...difference.expression, value: field('nested') } } }
    expect(evaluate({ rows: [{ nested: [] }] }, nested).status).toBe('unverified')
  })

  it('keeps valid checks and marks only the rejected suggestion unverified, even for the same line', () => {
    const valid = { ...difference, id: 'other' }
    for (const rule of [
      { ...difference, requirementId: 'line2' },
      { ...difference, kind: 'presence', expression: undefined, input: 'secret' },
      { ...difference, expression: { op: 'exec', command: 'untrusted' } },
      { ...difference, expression: { op: 'literal', value: true } },
      { ...difference, input: 'file1', extra: true },
      { ...difference, input: 'unknown' },
      null,
    ]) {
      for (const delta of [-2, 2]) {
        const result = evaluate({ rows: [{ expected: 9, actual: 7, delta }] }, rule, valid)
        expect(result).toMatchObject({
          status: delta === 2 ? 'fail' : 'unverified',
          checks: [
            { status: 'unverified', line: rule?.requirementId === 'line1' ? 1 : undefined },
            { ruleId: 'other', status: delta === 2 ? 'fail' : 'pass' },
          ],
        })
        expect(JSON.stringify(result)).not.toContain('untrusted')
      }
    }
  })

  it('accepts only redundant single-input bindings on advisory functions and keeps formal drafts strict', () => {
    const echoed = { ...difference, input: 'file1' }
    expect(() => parseDeliveryDraft({ rules: [echoed] }, context)).toThrow('Invalid validation draft')
    expect(evaluate({ rows: [{ expected: 9, actual: 7, delta: -2 }] }, echoed).status).toBe('pass')
    expect(evaluate({ rows: [{ expected: 9, actual: 7, delta: 2 }] }, echoed).status).toBe('fail')
    const two = buildAdvisoryContext(source, [target, { ...target, path: 'second.json' }])!
    const expression = {
      op: 'equals', left: { op: 'count', value: rows },
      right: { op: 'count', value: { op: 'input', alias: 'file2' } },
    }
    const results = evaluateAdvisoryRules(JSON.stringify({ rules: [
      { ...difference, id: 'cross', expression },
      { ...echoed, id: 'hidden', expression },
      { ...difference, id: 'mismatch', input: 'file2' },
    ] }), two, new Map([[target.path, ready('{"rows":[1]}')], ['second.json', ready('[1]')]]))
    expect(results.checks.map(check => check.status)).toEqual(['pass', 'unverified', 'unverified'])
  })

  it('rejects ambiguous or over-budget envelopes before scoring individual rules', () => {
    const many = Array.from({ length: 32 }, (_, index) => ({ ...difference, id: 'r' + index }))
    for (const raw of [
      'malformed', '{"rules":[],"rules":[]}', '{"rules":[{"id":"a","\\u0069d":"b"}]}',
      ' '.repeat(65536) + '{"rules":[]}', JSON.stringify({ rules: [difference], extra: true }),
      JSON.stringify({ rules: [difference, { id: difference.id }] }),
      JSON.stringify({ rules: [difference, ...Array(32).fill(null)] }),
      JSON.stringify({ rules: many }),
    ]) {
      expect(evaluateAdvisoryRules(raw, context, new Map())).toMatchObject({ status: 'unverified', checks: [] })
    }
    expect(evaluate({})).toMatchObject({ status: 'unverified', checks: [{ line: 1, status: 'unverified' }] })
  })

  it('charges a single evaluation budget across surviving rules', () => {
    const data = { rows: Array(600).fill({ expected: 9, actual: 7, delta: -2 }) }
    expect(evaluate(data, difference, null, { ...difference, id: 'again' }).checks).toMatchObject([
      { status: 'pass' }, { status: 'unverified' }, { status: 'unverified', reason: 'Validation work limit reached' },
    ])
  })

  it('separates a source title from the explicitly requested output section and preserves valid arithmetic', () => {
    const text = '# 交接清单\n每行满足 actual = expected + delta。notes.md 在「差额」小节列出变更。'
    const ctx = buildAdvisoryContext(text, [target, { path: 'notes.md', format: 'markdown' }])!
    const heading = { id: 'source', kind: 'markdown_heading', input: 'file2', requirementId: 'line1', title: '标题' }
    const candidate = JSON.stringify({ rules: [
      { ...heading, heading: '交接清单', level: 1 },
      { ...difference, requirementId: 'line2', input: 'file1' },
      { ...heading, id: 'section', requirementId: 'line2', heading: '差额' },
    ] })
    function check(markdown: string, delta: number) {
      return evaluateAdvisoryRules(candidate, ctx, new Map([
        [target.path, ready(JSON.stringify({ rows: [{ expected: 9, actual: 7, delta }] }))],
        ['notes.md', ready(markdown)],
      ]))
    }
    expect(check('# 交接报告\n## 差额', -2)).toMatchObject({
      status: 'unverified', checks: [
        { status: 'unverified', line: 1 }, { status: 'pass' }, { status: 'pass' },
      ],
    })
    expect(check('# 交接清单\n## 差额', 2).checks.map(c => c.status)).toEqual(['unverified', 'fail', 'pass'])
    expect(check('# 交接清单', -2).checks.map(c => c.status)).toEqual(['unverified', 'pass', 'fail'])
  })

  it.each([
    ['notes.md 必须包含标题 `## Risk`。', 2, 'pass'],
    ['notes.md must include the "Risk" section.', undefined, 'pass'],
    ['notes.md must include the "Risk register" section.', undefined, 'unverified'],
    ['notes.md 不需要包含标题 Risk。', undefined, 'unverified'],
    ['notes.md 必须包含标题 Risk。', 2, 'unverified'],
    ['notes.md 必须包含标题 `## Risk`。', undefined, 'unverified'],
    ['other.md 必须包含标题 Risk。notes.md 必须包含标题 Review。', undefined, 'unverified'],
    ['~~~md\nnotes.md 必须包含标题 Risk。\n~~~', undefined, 'unverified'],
  ] as const)('checks exact title, level and target evidence in %s', (text, level, expected) => {
    const ctx = buildAdvisoryContext(text, ['notes.md', 'other.md'].map(path => ({ path, format: 'markdown' })))!
    const id = text.startsWith('~~~') ? 'line2' : 'line1'
    const candidate = JSON.stringify({ rules: [
      { id: 'heading', requirementId: id, title: 'Check heading', kind: 'markdown_heading', input: 'file1', heading: 'Risk', level },
    ] })
    expect(evaluateAdvisoryRules(candidate, ctx, new Map([
      ['notes.md', ready('## Risk')], ['other.md', ready('')],
    ])).checks[0].status).toBe(expected)
  })

  it('does not copy source excerpts echoed by the generator into the receipt', () => {
    const report = evaluate({}, { id: 'unknown', requirementId: 'line1', kind: 'unverified',
      title: source, reason: 'Cannot interpret ' + source.replaceAll(' ', '\t') })
    expect(JSON.stringify(report)).not.toContain(source)
    expect(report.checks[0]).toMatchObject({ title: '来源规则', reason: '无法核实来源要求。' })
  })
})
