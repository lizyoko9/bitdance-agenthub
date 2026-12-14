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

  it('rejects invalid references, malformed JSON, code and duplicate keys without partial credit', () => {
    for (const rule of [
      { ...difference, requirementId: 'line2' },
      { ...difference, kind: 'presence', expression: undefined, input: 'secret' },
      { ...difference, expression: { op: 'exec', command: 'untrusted' } },
      { ...difference, expression: { op: 'literal', value: true } },
    ]) {
      expect(evaluate({}, { ...difference, id: 'other' }, rule)).toMatchObject({ status: 'unverified', checks: [] })
    }
    for (const raw of ['malformed', '{"rules":[],"rules":[]}']) {
      expect(evaluateAdvisoryRules(raw, context, new Map())).toMatchObject({ status: 'unverified', checks: [] })
    }
    expect(evaluate({})).toMatchObject({ status: 'unverified', checks: [{ line: 1, status: 'unverified' }] })
  })

  it('does not copy source excerpts echoed by the generator into the receipt', () => {
    const report = evaluate({}, { id: 'unknown', requirementId: 'line1', kind: 'unverified',
      title: source, reason: 'Cannot interpret ' + source.replaceAll(' ', '\t') })
    expect(JSON.stringify(report)).not.toContain(source)
    expect(report.checks[0]).toMatchObject({ title: '来源规则', reason: '无法核实来源要求。' })
  })
})
