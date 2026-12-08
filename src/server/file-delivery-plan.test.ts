import { describe, expect, it } from 'vitest'

import type { DeliverySnapshot } from './delivery-validation-engine'
import { selectFileDeliveryPlan } from './file-delivery-plan'
import { evaluateFileDeliveryRequirements } from './file-delivery-requirements'

describe('file delivery intent and content requirements', () => {
  it.each([
    ['请生成 report.json', 'create', 'report.json'],
    ['请更新 `report.json`', 'update', 'report.json'],
    ['把 report.json 改写成摘要', undefined, undefined],
    ['请把 report.json 更新一下。', 'update', 'report.json'],
    ['请校验 report.json', 'verify', 'report.json'],
    ['Verify output/weekly.json has field rows', 'verify', 'output/weekly.json'],
    ['核对 report.json？', 'verify', 'report.json'],
    ['请检查 report.json 是否包含字段 week', 'verify', 'report.json'],
    ['更新 report.json 使用本周数据', 'update', 'report.json'],
    ['生成 report.json 和 figures.xlsx', undefined, undefined],
    ['更新 report.json 或 summary.md。', undefined, undefined],
    ['更新 report.json或者summary.md。', undefined, undefined],
    ['更新 `../report.json`', undefined, undefined],
  ])('binds only explicit supported file requests (%s)', (text, intent, filename) => {
    const plan = selectFileDeliveryPlan(text)
    expect(plan?.intent).toBe(intent)
    expect(plan?.targets[0]?.path).toBe(filename)
  })

  it('compiles exact clauses and keeps the remaining business requirement unverified', () => {
    const plan = selectFileDeliveryPlan('请更新 report.json，week 必须等于 `2026-W48`，rows 必须是数组，且实际数据必须来自本周。')!
    expect(plan.requirements).toMatchObject([
      { kind: 'value', field: 'week', value: '2026-W48', requirement: 'week 必须等于 `2026-W48`' },
      { kind: 'type', field: 'rows', valueType: 'array', requirement: 'rows 必须是数组' },
      { kind: 'unsupported', requirement: '实际数据必须来自本周' },
    ])
    const files = new Map<string, DeliverySnapshot>([
      ['report.json', { status: 'ready', text: '{"week":"2026-W47","rows":[]}', sha256: '' }],
    ])
    expect(evaluateFileDeliveryRequirements(plan, files).get('report.json')).toEqual([
      { requirement: 'week 必须等于 `2026-W48`', status: 'fail', location: '$.week', expected: '"2026-W48"', observed: '"2026-W47"' },
      { requirement: 'rows 必须是数组', status: 'pass', location: '$.rows', expected: 'array', observed: 'array' },
      { requirement: '实际数据必须来自本周', status: 'unverified', reason: expect.any(String) },
    ])
  })

  it.each([
    ['请把本周数据保存到 report.json', '本周数据'],
    ['请生成一份包含营收的统计并保存到 report.json', '生成一份包含营收的统计'],
    ['Please save the latest budget estimate to report.json', 'the latest budget estimate'],
  ])('retains a substantive instruction before the path (%s)', (instruction, requirement) => {
    const plan = selectFileDeliveryPlan(instruction + '，rows 必须是数组。')!
    const finalSnapshot = { status: 'ready', text: '{"rows":[]}', sha256: 'new-digest' } as const
    expect(plan.targets).toEqual([{ path: 'report.json', format: 'json' }])
    expect(evaluateFileDeliveryRequirements(plan, new Map([['report.json', finalSnapshot]])).get('report.json')).toMatchObject([
      { requirement, status: 'unverified', reason: '文件路径前的内容要求没有可用的确定性检查。' },
      { requirement: 'rows 必须是数组', status: 'pass' },
    ])
  })

  it.each(['把结果保存到 report.json', 'Save the result to report.json'])(
    'binds a plain destination without inventing a content requirement (%s)',
    (instruction) => {
      const plan = selectFileDeliveryPlan(instruction)
      expect(plan).toEqual({
        intent: 'create',
        targets: [{ path: 'report.json', format: 'json' }],
        requirements: [],
      })
    },
  )

  it('associates explicit path qualifiers without applying an ambiguous assertion to the wrong file', () => {
    const plan = selectFileDeliveryPlan('生成 report.json 和 notes.md。\nreport.json 要求：必须包含字段 rows。notes.md 必须包含标题 `## Summary, Notes and Changes`。还必须包含字段 week。')!
    expect(plan.requirements).toMatchObject([
      { kind: 'field', path: 'report.json', field: 'rows' },
      { kind: 'heading', path: 'notes.md', heading: 'Summary, Notes and Changes', level: 2 },
      { kind: 'unsupported', requirement: '还必须包含字段 week', path: undefined },
    ])
  })

  it('checks a scalar strictly without coercing values or accepting duplicate keys', () => {
    const plan = selectFileDeliveryPlan('请验证 report.json：count 必须等于 3，flag 必须等于 true，note 必须等于 ""。')!
    const verify = (text: string) => evaluateFileDeliveryRequirements(
      plan,
      new Map([['report.json', { status: 'ready', text, sha256: '' }]]),
    ).get('report.json')
    expect(verify('{"count":3,"flag":true,"note":""}')?.map((check) => check.status)).toEqual(['pass', 'pass', 'pass'])
    expect(verify('{"count":"3","flag":false}')?.map((check) => check.status)).toEqual(['fail', 'fail', 'fail'])
    expect(verify('{"count":4,"count":3,"flag":true,"note":""}')?.map((check) => check.status)).toEqual(['fail', 'fail', 'fail'])
  })

  it('checks actual Markdown headings while ignoring lines inside code fences', () => {
    const plan = selectFileDeliveryPlan('验证 notes.md，必须包含标题 `## 本周结果`。')!
    const verify = (text: string) => evaluateFileDeliveryRequirements(
      plan,
      new Map([['notes.md', { status: 'ready', text, sha256: '' }]]),
    ).get('notes.md')
    expect(verify('## 本周结果\n本周内容')).toMatchObject([{ status: 'pass' }])
    expect(verify('# 本周结果')).toMatchObject([{ status: 'fail', expected: '## 本周结果' }])
    expect(verify('```md\n## 本周结果\n```')).toMatchObject([{ status: 'fail' }])
  })

  it('separates an unavailable snapshot from failure and preserves unsupported clauses', () => {
    const plan = selectFileDeliveryPlan('生成 report.json，必须包含字段 rows；按本周业务规则排序。')!
    const files = new Map<string, DeliverySnapshot>([['report.json', { status: 'unavailable', reason: '文件在检查期间发生变化。' }]])
    expect(evaluateFileDeliveryRequirements(plan, files).get('report.json')).toMatchObject([
      { status: 'unverified', reason: '文件在检查期间发生变化。' },
      { status: 'unverified', requirement: '按本周业务规则排序' },
    ])
  })
})
