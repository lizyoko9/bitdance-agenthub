import { describe, expect, it } from 'vitest'

import { verifyFactSet } from './delivery-advisory-facts'

const step = () => {}
const inventory = [
  { requirementId: 'line2', quote: 'A-07 账面 12 件，实物 12 件。', values: { sku: 'A-07', expected: 12, actual: 12 } },
  { requirementId: 'line2', quote: 'B-19 账面 9 件，实物 7 件。', values: { sku: 'B-19', expected: 9, actual: 7 } },
]
const definition = 'reconciliation.json 的 rows 每项是对象，含 sku、expected（账面）、actual（实物）、delta（实物减账面）。'
const detail = inventory.map(item => item.quote).join('')
const source = new Map([['line2', '本轮完成两项 SKU 核对：' + detail]])
const services = [
  { requirementId: 'line1', quote: 'api offset 3.', values: { name: 'api', offset: 3 } },
  { requirementId: 'line1', quote: 'cdn offset 0.', values: { name: 'cdn', offset: 0 } },
]
const schema = 'data.json services contain name, offset.'

describe('source evidence for keyed collections', () => {
  it('accepts independently grounded fields and complete evidence in either order', () => {
    expect(verifyFactSet([...inventory].reverse(), 'sku', definition, source, step)).toEqual({ ok: true, complete: true })
    expect(verifyFactSet(services, 'name', schema, new Map([['line1', '2 records: api offset 3. cdn offset 0.']]), step))
      .toEqual({ ok: true, complete: true })
  })

  it('distinguishes an omitted record from an unknown total', () => {
    expect(verifyFactSet(inventory.slice(1), 'sku', definition, source, step).ok).toBe(false)
    expect(verifyFactSet(inventory.slice(1), 'sku', definition, new Map([['line2', detail]]), step))
      .toEqual({ ok: true, complete: false })
    expect(verifyFactSet(services, 'name', schema, new Map([['line1', '3 records: api offset 3. cdn offset 0.']]), step).ok)
      .toBe(false)
    for (const extra of ['backup offset 8.', 'api offset 3.']) {
      const lines = new Map([['line1', '2 records: api offset 3. cdn offset 0. ' + extra]])
      expect(verifyFactSet(services, 'name', schema, lines, step).ok).toBe(false)
    }
  })

  it('recognizes a separate count header and rejects conflicting key evidence without a total', () => {
    const records = services.map((item, i) => ({ ...item, requirementId: 'line' + (i + 2) }))
    const lines = new Map([['line1', '2 records:'], ...records.map(item => [item.requirementId, item.quote] as [string, string])])
    expect(verifyFactSet(records, 'name', schema, lines, step)).toEqual({ ok: true, complete: true })
    expect(verifyFactSet(records.slice(0, 1), 'name', schema, lines, step).ok).toBe(false)
    const conflict = new Map([['line1', 'api offset 3. name=api offset 1.']])
    expect(verifyFactSet(services.slice(0, 1), 'name', schema, conflict, step).ok).toBe(false)
  })

  it('checks field associations and rejects values copied across records or labels', () => {
    for (const forged of [
      { sku: 'B-19', expected: 7, actual: 9 },
      { sku: 'B-19', expected: 12, actual: 7 },
      { sku: 'B-19', expected: 9, actual: 19 },
      { sku: 'B-1', expected: 9, actual: 7 },
      { sku: 'B-19', expected: '9', actual: 7 },
    ]) {
      const result = verifyFactSet([inventory[0], { ...inventory[1], values: forged }], 'sku', definition, source, step)
      expect(result.ok).toBe(false)
      expect(JSON.stringify(result)).not.toContain('B-19')
    }
    for (const quote of [detail, 'B-19 账面 9 件，实物 7', 'B-19 账面 9 件']) {
      expect(verifyFactSet([{ ...inventory[1], quote }], 'sku', definition, new Map([['line2', detail]]), step).ok).toBe(false)
    }
    expect(verifyFactSet(inventory, 'sku', definition.replace('（账面）', '（实物）'), source, step).ok).toBe(false)
    expect(verifyFactSet(inventory, 'sku', definition.replace('actual', 'unknown'), source, step).ok).toBe(false)
  })

  it.each(['17', '-7', '−7', '7.01', '7e1', '7-8'])('rejects a numeric substring of %s', number => {
    const quote = 'api offset ' + number + '.'
    const fact = { ...services[0], quote, values: { name: 'api', offset: 7 } }
    expect(verifyFactSet([fact], 'name', schema, new Map([['line1', quote]]), step).ok).toBe(false)
  })

  it('handles labeled keys, signed decimals and text fields', () => {
    const quote = 'name=app-2, offset: −3.25, state: live.'
    const fact = { requirementId: 'line1', quote, values: { name: 'app-2', offset: -3.25, state: 'live' } }
    expect(verifyFactSet([fact], 'name', schema + ' state.', new Map([['line1', quote]]), step))
      .toEqual({ ok: true, complete: false })
  })

  it('rejects missing and conflicting identities and propagates work exhaustion', () => {
    expect(verifyFactSet([], 'sku', definition, source, step).ok).toBe(false)
    expect(verifyFactSet(inventory, 'sku', definition, new Map(), step).ok).toBe(false)
    expect(verifyFactSet(inventory, 'other', definition, source, step).ok).toBe(false)
    expect(verifyFactSet([inventory[0], inventory[0]], 'sku', definition, source, step).ok).toBe(false)
    expect(() => verifyFactSet(inventory, 'sku', definition, source, () => { throw new Error('budget') })).toThrow('budget')
  })
})
