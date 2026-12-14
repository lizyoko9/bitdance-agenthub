import { expect, it } from 'vitest'

import { checkMarkdownCollection } from './delivery-advisory-markdown'

const inventory = {
  heading: '差异核对', key: 'sku', value: 'delta', signed: true,
  expected: new Map([['B-19', -2]]), ignoredKeys: new Set(['A-07']),
}
const check = (body: string, options = inventory) =>
  checkMarkdownCollection('## ' + options.heading + '\n' + body, options, () => {})

it.each([
  'B-19：-2 件。',
  '- B-19：delta -2（账面 9，实物 7）\n\nA-07 零差异，无需列入。',
  '- B-19：账面 9 件，实物 7 件，delta -2。',
  '| SKU | 账面 | 实物 | delta |\n| --- | --- | --- | --- |\n| B-19 | 9 | 7 | -2 |\n\n共 1 项差异，A-07 不列入。',
  '| SKU | 差额 |\n| --- | ---: |\n| B-19 | −2 |',
])('compares identified entries without counting separate explanatory text (%s)', body => {
  expect(check(body).status).toBe('pass')
})

it.each([
  'B-19：+2 件。',
  '- B-19：-20 件。',
  '- B-190：-2 件。',
  '本次无差异。',
  '- B-19: -2\n- B-19: -2',
  '- B-19: -2\n- unknown: +1',
  '~~~txt\nB-19: -2\n~~~\n## 后记\nB-19: -2',
  '> B-19: -2\n    B-19: -2',
])('rejects mismatches, duplicates and omissions (%s)', body => {
  const result = check(body)
  expect(result.status).toBe('fail')
  expect(result.reason).not.toContain('B-19')
})

it.each([
  'B-19: 7, 9', 'B-19: -2 or +2', 'B-19: -2%', 'B-19: delta -2 delta +2',
  'B-19: delta -2 or +2', '本次 B-19 数量可能减少两件。', 'B-19: -9007199254740993',
  '## 差异核对\nB-19: -2',
  '| SKU | delta | delta |\n| --- | --- | --- |\n| B-19 | +2 | -2 |',
  '| SKU | a | b |\n| --- | --- | --- |\n| B-19 | 7 | -2 |',
])('abstains for ambiguous evidence (%s)', body => {
  expect(check(body).status).toBe('unverified')
})

it('matches service offsets in either order and enforces positive signs only when requested', () => {
  const options = {
    heading: '调整', key: 'service', value: 'offset', signed: true,
    expected: new Map([['api-v2', 3], ['proxy', -0.5]]), ignoredKeys: new Set(['cdn']),
  }
  expect(check('1. proxy: −0.5\n2. `api-v2` +3\ncdn 不变。', options).status).toBe('pass')
  const table = 'offset | service\n---: | ---\n-0.5 | proxy\n3 | api-v2'
  expect(check(table, options)).toMatchObject({ status: 'fail', line: 5 })
  expect(check(table, { ...options, signed: false }).status).toBe('pass')
  expect(check(table.replace('3 | api-v2', '+3 | api-v2'), options).status).toBe('pass')
})

it('skips fenced examples and locates a conflict in the unique real section', () => {
  const text = '```md\r\n## 差异核对\r\nB-19: -2\r\n```\r\n## 差异核对 ##\r\nB-19: +2'
  expect(checkMarkdownCollection(text, inventory, () => {})).toMatchObject({ status: 'fail', line: 6 })
  expect(checkMarkdownCollection('## OTHER\nB-19: -2', inventory, () => {}).status).toBe('fail')
})

it('does not use an empty input as evidence and charges the shared budget', () => {
  expect(check('', { ...inventory, expected: new Map(), ignoredKeys: new Set() }).status).toBe('unverified')
  expect(check('无变化。', { ...inventory, expected: new Map() }).status).toBe('pass')
  let remaining = 2
  expect(() => checkMarkdownCollection('## 差异核对\nB-19: -2', inventory, () => {
    if (--remaining < 0) throw new Error('budget exhausted')
  })).toThrow('budget exhausted')
})
