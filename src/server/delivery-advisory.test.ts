import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import type { WorkspaceRow } from '@/db/schema'

import { bindDeliverySource } from './delivery-advisory'
import { selectOrdinaryDelivery } from './file-delivery-plan'

const update = '请更新 report.json。rows 必须是数组。'
const instructions = '认真完成用户的文件更新要求。先读取工作区中的 source.md，按其中的来源记录和交付规则写文件。source.md 只读。'

it.each([
  '请根据 source.md 更新 report.json。rows 必须是数组。',
  '请按照 `source.md` 中的要求，更新 report.json。rows 必须是数组。',
  '先读取 source.md，按其中要求更新 report.json。rows 必须是数组。',
  'Based on source.md, update report.json. rows must be an array.',
])('binds a source without adding it to writable targets for %s', prompt => {
  expect(selectOrdinaryDelivery(prompt, '')).toMatchObject({
    source: { sourcePath: 'source.md', origin: 'user' },
    plan: { targets: [{ path: 'report.json' }], requirements: [{ kind: 'type', field: 'rows', valueType: 'array' }] },
  })
})

it('binds configured instructions but does not choose between conflicting sources', () => {
  expect(selectOrdinaryDelivery(update, instructions)?.source).toEqual({ origin: 'agent', sourcePath: 'source.md' })
  for (const text of ['请根据 a.md 和 b.md 更新 report.json。', '请根据 other.md 更新 report.json。']) {
    expect(selectOrdinaryDelivery(text, instructions)?.source).toEqual({ origin: 'user', sourcePath: undefined })
  }
  expect(selectOrdinaryDelivery('请根据 report.md 更新 report.md。', '')?.source?.sourcePath).toBeUndefined()
})

it.each([
  '示例中参考 source.md 中的要求。',
  '请先读取 source.md。',
  '根据 ../outside.md 更新 report.json。',
  '根据 /etc/secret.txt 更新 report.json。',
  '根据 https://example.org/source.md 更新 report.json。',
  '根据 config.json 更新 report.json。',
  '示例\n    根据 source.md 更新 report.json',
  '示例\n```\n根据 source.md 更新 report.json\n```',
])('does not authorize a source from %s', systemPrompt => {
  expect(selectOrdinaryDelivery(update, systemPrompt)?.source).toBeUndefined()
})

it('matches a successful, complete native read of the actual path and original contents only', async () => {
  const rootPath = mkdtempSync(path.join(tmpdir(), 'advisory-'))
  try {
    const file = path.join(rootPath, 'source.md')
    writeFileSync(file, 'Verify sums')
    const workspace = { mode: 'sandbox', rootPath } as WorkspaceRow
    const { source, plan } = selectOrdinaryDelivery(update, instructions)!
    const bind = (canRead: boolean) => bindDeliverySource(workspace, source!, plan.targets, canRead, new AbortController().signal)
    expect((await bind(false)).skipped?.status).toBe('unverified')
    const binding = await bind(true)
    const read = { content: 'Verify sums', truncated: false, absolutePath: file }
    binding.observeRead!({ ...read, truncated: true })
    binding.observeRead!({ ...read, absolutePath: path.join(rootPath, 'other.md') })
    binding.observeRead!({ ...read, absolutePath: 'source.md' })
    expect(await binding.invalidReason!()).toBeTruthy()
    binding.observeRead!(read)
    expect(await binding.invalidReason!()).toBeUndefined()
    writeFileSync(file, 'Changed')
    expect(await binding.invalidReason!()).toBeTruthy()
  } finally {
    rmSync(rootPath, { recursive: true, force: true })
  }
})
