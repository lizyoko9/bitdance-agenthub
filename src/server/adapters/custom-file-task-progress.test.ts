import { expect, it } from 'vitest'

import { selectFileDeliveryPlan } from '@/server/file-delivery-plan'

import { CustomFileTaskProgress } from './custom-file-task-progress'

it('keeps short checks after a long escaped value without changing the acceptance plan', () => {
  const label = '闲'.repeat(160)
  const pattern = '<'.repeat(180)
  const plan = selectFileDeliveryPlan(
    `请更新 report.json。label 必须等于 "${label}"。pattern 必须等于 "${pattern}"。count 必须等于 3。ready 必须等于 true。`,
  )!
  expect(plan.requirements.map(item => item.kind)).toEqual(Array(4).fill('value'))
  const original = structuredClone(plan)
  const progress = new CustomFileTaskProgress(plan, '/workspace', true)
  const note = progress.message()!
  expect(Buffer.byteLength(JSON.stringify(note)) + 1).toBeLessThanOrEqual(2048)
  expect(JSON.parse(note.content.split('\n')[2])).toMatchObject({
    pending: [{ field: 'label', value: label }, { field: 'count', value: 3 }, { field: 'ready', value: true }],
    omitted: 1,
  })
  expect(progress.message()).toEqual(note)
  expect(plan).toEqual(original)
})

it('reuses space for relevant checks when the targets alone exceed the wire limit', () => {
  const longPath = '目录'.repeat(32).concat('/').repeat(10) + 'raw.json'
  const plan = selectFileDeliveryPlan(`请更新 "${longPath}" 和 summary.json。summary.json 中的 count 必须等于 3。`)!
  expect(plan.targets).toHaveLength(2)
  const note = new CustomFileTaskProgress(plan, '/workspace', true).message()!
  expect(Buffer.byteLength(JSON.stringify(note)) + 1).toBeLessThanOrEqual(2048)
  expect(JSON.parse(note.content.split('\n')[2])).toMatchObject({
    targets: [{ path: 'summary.json' }],
    pending: [{ path: 'summary.json', field: 'count', value: 3 }],
    omitted: 1,
  })
})
