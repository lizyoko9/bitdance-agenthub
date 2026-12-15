import { describe, expect, it } from 'vitest'

import { advisoryGrammar, buildAdvisoryContext, evaluateAdvisoryRules } from './delivery-advisory-rules'
import { parseDeliveryDraft, type DeliverySnapshot } from './delivery-validation-engine'

const source = '2 records: north target 10, measured 9. south target 20, measured 20.'
const schema = 'stats.json 的 entries 含 site、target、measured、shift。'
const report = 'week.md 在「异常」小节列出非零变化的 site 及带符号的 shift。'
const constraints = [{ id: 'map', requirementId: 'line2', quote: schema + report }]
const targets = [{ path: 'stats.json', format: 'json' as const }, { path: 'week.md', format: 'markdown' as const }]
const rows = [{ site: 'north', target: 10, measured: 9, shift: -1 }, { site: 'south', target: 20, measured: 20, shift: 0 }]
const facts = rows.map(({ site, target, measured }) => ({
  id: site, requirementId: 'line1', quote: source, values: { site, target, measured },
}))
const common = { collection: 'entries', key: 'site' }
const fromSource = { ...common, kind: 'match_facts' }
const fromReport = { ...common, kind: 'match_collection', value: 'shift' }
const proposal = { facts, constraints, deliverables: [], rules: [fromSource, fromReport] }
const files = targets.map((_, i) => ({ input: 'file' + (i + 1), requirementId: 'line2' }))
const legacy = {
  ...proposal, deliverables: files, rules: [
    { ...fromSource, id: 'records', requirementId: 'line1', input: 'file1', title: '记录', factIds: ['north', 'south'] },
    { ...fromReport, id: 'cross', requirementId: 'line2', input: 'file2', title: '报告', constraintId: 'map',
      nonzero: true, signed: true, factIds: ['north', 'south'] },
  ],
}
const ready = (text: string): DeliverySnapshot => ({ status: 'ready', text, sha256: 'fixture' })
const text = '## 异常\n- north: -1\n'
const original = source + '\n' + schema + report

function check(overrides: Record<string, unknown> = {}, entries = rows, markdown = text, lines = original) {
  return evaluateAdvisoryRules(JSON.stringify({ ...proposal, ...overrides }),
    buildAdvisoryContext(lines, targets)!, new Map([
      ['stats.json', ready(JSON.stringify({ entries }))], ['week.md', ready(markdown)],
    ]))
}

describe('advisory collection intents', () => {
  it.each([proposal, legacy])('binds the declared evidence and reports contradictions at the real input', draft => {
    const result = check(draft, [...rows].reverse())
    expect(result.status).toBe('pass')
    expect(result.checks.map(c => c.line)).toEqual([2, 2])
    expect(JSON.stringify(result)).not.toContain(source)
    expect(check(draft, []).checks.map(c => c.status)).toEqual(['fail', 'unverified'])
    expect(check(draft, [rows[0], rows[0]]).checks.map(c => c.status)).toEqual(['fail', 'fail'])
    expect(check(draft, [{ ...rows[0], target: 11, measured: 10 }, rows[1]]).checks[0]).toMatchObject({
      status: 'fail', location: 'stats.json → $.entries[0].target',
    })
    expect(check(draft, rows, '## 异常\nnorth: +1').checks[1]).toMatchObject({
      status: 'fail', location: 'week.md → L2',
    })
    expect(check(draft, rows, '## 异常\n本周无变化。').checks[1].status).toBe('fail')
  })

  it('uses short rules only in the advisory grammar and retains ordinary rule IDs', () => {
    const context = buildAdvisoryContext(original, targets)!
    expect(advisoryGrammar(context)).toContain('{"kind":"match_facts","collection":"services","key":"name"}')
    expect(() => parseDeliveryDraft({ rules: [fromSource] }, context)).toThrow()
    const presence = { kind: 'presence', id: 'collection-1', requirementId: 'line2', title: 'file', input: 'file1' }
    const result = check({ rules: [fromSource, presence, fromReport] })
    expect(result.status).toBe('pass')
    expect(result.checks[1].ruleId).toBe(presence.id)
    expect(new Set(result.checks.map(c => c.ruleId)).size).toBe(3)
    expect(check({ rules: Array(33).fill(fromSource) }).checks).toEqual([])
  })

  it('does not infer file roles, headings or constraints from ambiguous text or the artifact itself', () => {
    for (const quote of [
      schema + report + report.replace('异常', '明细'),
      schema + report.replace('在「异常」小节', ''),
      schema + report.replace('带符号', '不需要带符号'),
      schema + report.replace('week.md', 'other.md'),
      schema.replace('stats.json', 'outside/stats.json') + report,
    ]) {
      const draft = { constraints: [{ ...constraints[0], quote }] }
      expect(check(draft, rows, '## 异常\nnorth: +1', source + '\n' + quote).checks[1].status).toBe('unverified')
    }
    expect(check({ constraints: [...constraints, { ...constraints[0], id: 'another' }] }).checks
      .every(item => item.status === 'unverified')).toBe(true)
  })

  it('does not silently drop contradictory parameters or accept extra capabilities', () => {
    for (const extra of [
      { heading: '其他' }, { input: 'file3' }, { otherInput: 'file1' }, { constraintId: 'missing' },
      { signed: false }, { nonzero: false }, { factIds: ['north'] }, { factIds: ['south', 'unknown'] },
      { path: '../elsewhere' }, { expression: { op: 'literal', value: true } },
    ]) {
      const result = check({ rules: [fromSource, { ...fromReport, ...extra }] }, rows, '## 异常\nnorth: +1')
      expect(result.checks.slice(0, 2).map(c => c.status)).toEqual(['pass', 'unverified'])
    }
    const badLine = { ...legacy.rules[0], requirementId: 'line3' }
    expect(check({ rules: [badLine] }, rows, text, original + '\nNothing relevant').checks[0].status).toBe('unverified')
  })

  it('proves redundant fact references, requiring one exact record per key and a matching count', () => {
    for (const quote of [
      source.replace('2 records: ', ''), source.replace('2 records', '3 records'),
      source.replace('target 10', 'target 20'), source.replace('south', 'north'), source + ' north target 10, measured 9.',
    ]) {
      const draft = { ...legacy, facts: facts.map(item => ({ ...item, quote })) }
      const result = check(draft, [], text, quote + '\n' + schema + report)
      expect(result.checks.slice(0, 2).map(c => c.status)).toEqual(['unverified', 'unverified'])
    }
    const reportOnly = check({ ...legacy, rules: [legacy.rules[1]] })
    expect(reportOnly.checks[0].status).toBe('pass')
    expect(reportOnly.status).toBe('unverified')
    expect(reportOnly.checks.some(c => c.line === 1 && c.status === 'unverified')).toBe(true)
  })

  it('resolves only unique, explicit keyed relationships between JSON files', () => {
    const declaration = 'stats.json entries contain site, shift. Each site must be unique.'
    const line = 'stats.json entries and backup.json archived must match by site and shift.'
    const context = buildAdvisoryContext(declaration + '\n' + line, [targets[0], { path: 'backup.json', format: 'json' }])!
    const mirror = { ...fromReport, otherCollection: 'archived' }
    const evaluate = (first = rows, second = rows, override = {}) => evaluateAdvisoryRules(JSON.stringify({
      constraints: [
        { id: 'map', quote: declaration, requirementId: 'line1' }, { id: 'mirror', quote: line, requirementId: 'line2' },
      ],
      rules: [{ ...common, kind: 'unique_by' }, { ...mirror, ...override }],
    }), context, new Map([
      ['stats.json', ready(JSON.stringify({ entries: first }))],
      ['backup.json', ready(JSON.stringify({ archived: second }))],
    ]))
    expect(evaluate().status).toBe('pass')
    expect(evaluate([rows[0], rows[0]]).checks[0].status).toBe('fail')
    expect(evaluate(rows, rows.slice(1)).checks[1].status).toBe('fail')
    expect(evaluate(rows, rows, { input: 'file2' }).checks[1].status).toBe('unverified')
  })

  it('preserves the symmetric full form with both JSON arrays named alike', () => {
    const quote = 'stats.json and backup.json entries must match by site and shift.'
    const context = buildAdvisoryContext(quote, [targets[0], { path: 'backup.json', format: 'json' }])!
    const rules = [{ ...fromReport, id: 'same', title: '双方比对', input: 'file2', otherInput: 'file1',
      constraintId: 'map', otherCollection: 'entries', requirementId: 'line1' }]
    const evidence = { constraints: [{ id: 'map', requirementId: 'line1', quote }], rules }
    const snapshot = ready(JSON.stringify({ entries: rows }))
    const result = evaluateAdvisoryRules(JSON.stringify(evidence), context, new Map([
      ['stats.json', snapshot], ['backup.json', snapshot],
    ]))
    expect(result.status).toBe('pass')
    expect(result.checks[0].location).toBe('stats.json → $.entries')
  })
})
