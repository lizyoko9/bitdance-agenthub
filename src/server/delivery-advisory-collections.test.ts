import { describe, expect, it } from 'vitest'

import { advisoryGrammar, buildAdvisoryContext, evaluateAdvisoryRules } from './delivery-advisory-rules'
import { parseDeliveryDraft, type DeliverySnapshot } from './delivery-validation-engine'

const records = '2 records: api offset 3. cdn offset 0.'
const mapping = 'data.json services contain name, offset. Each name must be unique.'
const mirror = 'data.json services and copy.json backups must match by name and offset.'
const source = [records, mapping, mirror].join('\n')
const targets = ['data.json', 'copy.json'].map(path => ({ path, format: 'json' as const }))
const rows = [{ name: 'api', offset: 3 }, { name: 'cdn', offset: 0 }]
const facts = rows.map(values => ({
  id: values.name, requirementId: 'line1', quote: `${values.name} offset ${values.offset}.`, values,
}))
const constraints = [
  { id: 'mapping', requirementId: 'line2', quote: mapping },
  { id: 'mirror', requirementId: 'line3', quote: mirror },
]
const deliverables = [{ input: 'file1', requirementId: 'line2' }, { input: 'file2', requirementId: 'line3' }]
const common = { input: 'file1', collection: 'services', key: 'name', requirementId: 'line2', constraintId: 'mapping' }
const unique = { ...common, id: 'unique', kind: 'unique_by', title: 'Unique service names' }
const match = { ...common, id: 'facts', kind: 'match_facts', title: 'Expected offsets', factIds: ['api', 'cdn'] }
const compare = {
  ...common, id: 'mirror', kind: 'match_collection', title: 'Match backup offsets',
  requirementId: 'line3', constraintId: 'mirror', otherInput: 'file2', otherCollection: 'backups', value: 'offset',
}
const proposal = { facts, constraints, deliverables, rules: [unique, match, compare] }
const ready = (text: string): DeliverySnapshot => ({ status: 'ready', text, sha256: 'test' })

function check(changes: Record<string, unknown> = {}, first: unknown = rows, second: unknown = [...rows].reverse(), lines = source) {
  const files = new Map([
    ['data.json', ready(JSON.stringify({ services: first }))],
    ['copy.json', ready(JSON.stringify({ backups: second }))],
  ])
  return evaluateAdvisoryRules(JSON.stringify({ ...proposal, ...changes }), buildAdvisoryContext(lines, targets)!, files)
}

describe('source-backed advisory collections', () => {
  it('matches real scalar facts independent of row order and preserves strict formal parsing', () => {
    const context = buildAdvisoryContext(source, targets)!
    expect(() => parseDeliveryDraft(proposal, context)).toThrow()
    expect(() => parseDeliveryDraft({ rules: [compare] }, context)).toThrow()
    expect(advisoryGrammar(context)).not.toContain(records)
    const result = check()
    expect(result.status).toBe('pass')
    expect(result.checks.map(item => item.ruleId)).toEqual(['unique', 'facts', 'mirror'])
    expect(JSON.stringify(result)).not.toContain('api offset 3.')
  })

  it('checks missing, repeated, empty, fabricated and mistyped data with concrete failure locations', () => {
    const duplicate = [rows[0], rows[0]]
    expect(check({}, duplicate).checks[0]).toMatchObject({ status: 'fail', location: 'data.json → $.services[1].name' })
    expect(check({}, []).checks.map(item => item.status)).toEqual(['unverified', 'fail', 'fail'])
    expect(check({}, [rows[1]]).checks[1].status).toBe('fail')
    expect(check({}, [{ name: 'api', offset: 9 }, rows[1]]).checks[1]).toMatchObject({
      status: 'fail', location: 'data.json → $.services[0].offset',
    })
    for (const backups of [
      duplicate, [rows[0], { name: 'other', offset: 0 }], [rows[0], { name: 'cdn', offset: '0' }],
      [rows[0], { name: 'cdn' }], [rows[0], { offset: 0 }], [], null,
    ]) expect(check({}, rows, backups).checks[2].status).toBe('fail')
    expect(check({}, [], []).checks[2].status).toBe('unverified')
  })

  it('abstains when distinct JSON integers would collapse to one JavaScript number', () => {
    for (const row of ['{"name":"api","offset":9007199254740992}', '{"name":9007199254740992,"offset":3}']) {
      const snapshots = new Map([
        ['data.json', ready(`{"services":[${row}]}`)],
        ['copy.json', ready(`{"backups":[${row.replace('9007199254740992', '9007199254740993')}]}`)],
      ])
      const result = evaluateAdvisoryRules(JSON.stringify(proposal), buildAdvisoryContext(source, targets)!, snapshots)
      expect(result.checks[2].status).toBe('unverified')
    }
  })

  it('does not borrow fields from a second file or a negated requirement', () => {
    for (const quote of [
      'data.json services contain name. copy.json backups contain offset.',
      'data.json services must not contain name, offset.',
    ]) {
      const result = check({ constraints: [{ ...constraints[0], quote }, constraints[1]] },
        rows, rows, [records, quote, mirror].join('\n'))
      expect(result.checks[1].status).toBe('unverified')
      expect(result.checks[2].status).toBe('pass')
    }
  })

  it('isolates unsupported extractions and never mistakes unknown totals for complete coverage', () => {
    for (const edits of [
      { facts: [facts[0]] }, { facts: [facts[1], ...facts] },
      { facts: [{ ...facts[0], quote: 'api offset 30.' }, facts[1]] },
      { facts: [{ ...facts[0], values: { name: 'api', offset: 0 } }, facts[1]] },
      { facts: [{ ...facts[0], requirementId: 'line7' }, facts[1]] },
      { rules: [unique, { ...match, factIds: ['api', 'api'] }, compare] },
    ]) {
      const result = check(edits)
      expect(result.status).toBe('unverified')
      expect(result.checks.slice(0, 3).map(x => x.status)).toEqual(['pass', 'unverified', 'pass'])
    }
    expect(check({}, rows, rows, source.replace('2 records: ', '')).checks[1].status).toBe('unverified')
    expect(check({}, rows, rows, '# ' + source).checks[1].status).toBe('unverified')
  })

  it('requires exact authorized aliases, file paths, fields and evidence for each comparison', () => {
    for (const edits of [
      { constraints: [constraints[0]] },
      { constraints: [constraints[0], { ...constraints[1], quote: 'copy.json matches invented values' }] },
      { deliverables: [{ ...deliverables[0] }, { input: 'file2', requirementId: 'line1' }] },
      { deliverables: [deliverables[0], deliverables[1], deliverables[1]] },
      { rules: [unique, match, { ...compare, otherInput: 'file3' }] },
      { rules: [unique, match, { ...compare, value: 'set' }] },
      { rules: [unique, match, { ...compare, otherCollection: 'unlisted' }] },
    ]) expect(check(edits).checks[2].status).toBe('unverified')
  })

  it('keeps unused declarations visible even on a source line with a successful check', () => {
    const result = check({ facts: [...facts, { ...facts[0], id: 'extra' }] })
    expect(result.status).toBe('unverified')
    expect(result.checks.at(-1)).toMatchObject({ status: 'unverified', title: '来源提取' })
  })

  it('does not inherit a different field’s uniqueness or a negated relationship', () => {
    const changed = mapping.replace('name must be unique', 'offset must be unique')
    const negative = mirror.replace('must match', 'must not match')
    const result = check({ constraints: [
      { ...constraints[0], quote: changed }, { ...constraints[1], quote: negative },
    ] }, rows, rows, [records, changed, negative].join('\n'))
    expect(result.checks.slice(0, 3).map(c => c.status)).toEqual(['unverified', 'pass', 'unverified'])
    expect(check({}, rows, rows, source.replace(mirror, 'Never assume ' + mirror)).checks[2].status).toBe('unverified')
  })

  it('does not copy echoed extracts into the receipt', () => {
    const result = check({ rules: [{ ...match, title: facts[0].quote }, compare] })
    expect(result.checks[0]).toMatchObject({ status: 'pass', title: '来源规则' })
    expect(JSON.stringify(result)).not.toContain(facts[0].quote)
  })

  it('requires source evidence for the target section, field, filter and sign convention', () => {
    const report = 'data.json 的 services 含 name 和 offset。release.md 在「变更」小节列出非零记录的 name 及带符号的 offset。'
    const ctx = buildAdvisoryContext(report, [targets[0], { path: 'release.md', format: 'markdown' }])!
    const files = new Map([
      ['data.json', ready(JSON.stringify({ services: rows }))],
      ['release.md', ready('## 变更\n- api: +3\ncdn 无变化。')],
    ])
    const item = {
      ...common, id: 'release', title: '变更', kind: 'match_collection', requirementId: 'line1',
      otherInput: 'file2', heading: '变更', value: 'offset', signed: true, nonzero: true,
    }
    const run = (overrides: Record<string, unknown>) => evaluateAdvisoryRules(JSON.stringify({
      constraints: [{ id: 'mapping', requirementId: 'line1', quote: report }],
      deliverables: deliverables.map(d => ({ ...d, requirementId: 'line1' })), rules: [{ ...item, ...overrides }],
    }), ctx, files)
    expect(run({}).status).toBe('pass')
    for (const overrides of [{ heading: '别处' }, { signed: false }, { nonzero: false }, { value: 'services' }]) {
      expect(run(overrides).status).toBe('unverified')
    }
    files.set('release.md', ready('## 变更\n- api: 3\n'))
    expect(run({}).checks[0]).toMatchObject({ status: 'fail', location: 'release.md → L2' })
  })

  it('preserves shared limits and rule order across ordinary and new checks', () => {
    const presence = { id: 'present', title: 'File', kind: 'presence', input: 'file1', requirementId: 'line2' }
    const mixed = check({ rules: [presence, unique, null, match, compare] })
    expect(mixed.checks.map(x => x.ruleId)).toEqual(['present', 'unique', undefined, 'facts', 'mirror'])
    expect(check({ rules: [presence, { ...unique, id: 'present' }] }).checks).toHaveLength(0)
    expect(check({ facts: Array(33).fill(facts[0]) }).checks).toHaveLength(0)
    expect(check({ rules: Array.from({ length: 33 }, (_, i) => ({ ...unique, id: 'u' + i })) }).checks).toHaveLength(0)
    const huge = Array.from({ length: 6000 }, (_, i) => ({ name: i, offset: 0 }))
    const capped = check({ rules: [unique, { ...unique, id: 'again' }, presence] }, huge)
    expect(capped.checks.slice(0, 3).map(x => x.status)).toEqual(['pass', 'unverified', 'unverified'])
  })
})
