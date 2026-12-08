import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceRow } from '@/db/schema'

import * as snapshots from './delivery-validation-snapshot'
import { MAX_DELIVERY_FILE_BYTES } from './delivery-validation-engine'
import { captureFileDeliveryBaseline, checkFileDelivery, selectFileDeliveryTargets } from './file-delivery-check'
import { selectFileDeliveryPlan } from './file-delivery-plan'

describe('ordinary file delivery selection', () => {
  it.each([
    ['生成 weekly.json', [{ path: 'weekly.json', format: 'json' }]],
    ['把结果保存到 output/report.json', [{ path: 'output/report.json', format: 'json' }]],
    ['请生成一份周报，保存到 `./output/本周周报.md`。\n内容包括本周进度。', [
      { path: 'output/本周周报.md', format: 'markdown' },
    ]],
    ['撰写周报并保存为 output/weekly.txt', [{ path: 'output/weekly.txt', format: 'text' }]],
    ['请生成文件.json。', [{ path: '文件.json', format: 'json' }]],
    ['最终交付 a.json和`notes.txt`。', [
      { path: 'a.json', format: 'json' }, { path: 'notes.txt', format: 'text' },
    ]],
    ['Please save the summary to "output/final report.md".', [{ path: 'output/final report.md', format: 'markdown' }]],
    ['Create a file named report.json', [{ path: 'report.json', format: 'json' }]],
  ])('selects declared output files from %s', (message, targets) => {
    expect(selectFileDeliveryTargets(message)).toEqual(targets)
  })

  it.each([
    '当前约定的周报交付路径是什么？',
    '读取 output/report.json 并总结一下。',
    '生成 `output/report.json` 的使用说明。',
    '请解释这句指令的意思：生成 output/report.json',
    '> 生成 output/report.json',
    '\n    生成 output/report.json',
    '```\n生成 output/report.json\n```',
    '生成 output/report.json，只在聊天中展示。',
    '生成 output/report.json，但不要创建任何文件。',
    '生成 output/report.json 或 summary.md。',
    '生成 weekly.json 和 figures.xlsx',
    '生成 ../weekly.json',
    '生成 /tmp/weekly.json',
    '生成 `C:\\temp\\weekly.json`',
    '生成 https://example.com/report.json',
    '生成 foo.json.sh',
    '/deploy output/report.json',
  ])('avoids inferring a deliverable from %s', (message) => {
    expect(selectFileDeliveryTargets(message)).toEqual([])
  })
})

describe('ordinary file delivery checks', () => {
  let fixture: string
  let workspace: WorkspaceRow
  let signal: AbortSignal

  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const absolutePath = (relative: string) => path.join(workspace.rootPath, relative)

  function plan(message: string) {
    const selected = selectFileDeliveryPlan(message)
    if (!selected) throw new Error(`Expected an explicit file plan for ${message}`)
    return selected
  }

  beforeEach(async () => {
    fixture = await mkdtemp(path.join(tmpdir(), 'agenthub-file-delivery-'))
    const rootPath = path.join(fixture, 'workspace')
    await mkdir(rootPath)
    workspace = { id: 'ws', conversationId: 'conv', mode: 'sandbox', rootPath, boundPath: null, createdAt: 0 }
    signal = new AbortController().signal
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(fixture, { recursive: true, force: true })
  })

  it('fails an untouched old but valid deliverable and records the same before/after digest', async () => {
    const old = '{"week":"2026-W47"}'
    await writeFile(absolutePath('report.json'), old)
    const delivery = plan('请更新 report.json')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    expect(baseline.files.get('report.json')).toEqual({ status: 'ready', sha256: digest(old) })
    const { checks, root } = await checkFileDelivery(workspace, delivery, baseline, new Map(), signal)
    expect(root).toEqual(baseline.root)
    expect(checks).toEqual([{
      path: 'report.json', format: 'json', status: 'fail', formatStatus: 'pass',
      sha256: digest(old), evidence: { intent: 'update', change: 'unchanged', write: 'unverified', beforeSha256: digest(old) },
      requirements: [], reason: '文件内容与执行前一致，本轮没有交付新内容。',
    }])
  })

  it('distinguishes an exact same-byte run write from observed new content', async () => {
    const content = '{"week":"2026-W48"}'
    await writeFile(absolutePath('report.json'), content)
    const delivery = plan('生成 report.json')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    await writeFile(absolutePath('report.json'), content)
    const writes = new Map([[absolutePath('report.json'), digest(content)]])
    const { checks } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(checks[0]).toMatchObject({
      status: 'fail', formatStatus: 'pass', evidence: {
        change: 'unchanged', write: 'verified', beforeSha256: digest(content),
      },
    })
  })

  it.each([
    ['2026-W47', 'fail'],
    ['2026-W48', 'pass'],
  ])('checks the explicit week %s independently from the verified write', async (week, status) => {
    const old = '{"week":"2026-W46"}'
    await writeFile(absolutePath('report.json'), old)
    const delivery = plan('请更新 report.json，week 必须等于 `2026-W48`。')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    const content = JSON.stringify({ week })
    await writeFile(absolutePath('report.json'), content)
    const writes = new Map([[absolutePath('report.json'), digest(content)]])
    const { checks } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(checks[0]).toMatchObject({
      status, formatStatus: 'pass', sha256: digest(content), evidence: { intent: 'update', change: 'changed', write: 'verified' },
      requirements: [expect.objectContaining({ status, requirement: expect.stringContaining('week') })],
    })
    if (status === 'fail') {
      expect(checks[0].requirements?.[0]).toMatchObject({
        expected: expect.stringContaining('2026-W48'),
        observed: expect.stringContaining('2026-W47'),
      })
    }
  })

  it('distinguishes a newly created file from a file that was already there', async () => {
    const content = '# Summary\n'
    const delivery = plan('生成 notes.md')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    expect(baseline.files.get('notes.md')).toEqual({ status: 'missing' })
    await writeFile(absolutePath('notes.md'), content)
    const writes = new Map([[absolutePath('notes.md'), digest(content)]])
    const { checks } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(checks[0]).toMatchObject({
      status: 'pass', formatStatus: 'pass', sha256: digest(content),
      evidence: { intent: 'create', change: 'created', write: 'verified' },
    })
  })

  it.each([
    ['other-path', 'new'],
    ['report.json', 'old'],
  ])('leaves attribution unverified with ledger entry for %s and digest of %s content', async (writePath, writtenState) => {
    const old = '{"total":1}'
    const content = '{"total":2}'
    await writeFile(absolutePath('report.json'), old)
    const delivery = plan('更新 report.json')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    await writeFile(absolutePath('report.json'), content)
    const writes = new Map([[absolutePath(writePath), digest(writtenState === 'old' ? old : content)]])
    const { checks } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(checks[0]).toMatchObject({
      status: 'unverified', formatStatus: 'pass',
      evidence: { change: 'changed', write: 'unverified', beforeSha256: digest(old) },
    })
  })

  it('checks an existing snapshot on a verification-only request without requiring a write', async () => {
    const content = '{"total":3}'
    await writeFile(absolutePath('report.json'), content)
    const { checks } = await checkFileDelivery(workspace, plan('验证 report.json'), undefined, new Map(), signal)
    expect(checks).toEqual([{
      path: 'report.json', format: 'json', status: 'pass', formatStatus: 'pass', sha256: digest(content),
      evidence: { intent: 'verify', change: 'not_required', write: 'not_required' }, requirements: [],
    }])
  })

  it('leaves unsupported requirements unverified even when creation and format are verified', async () => {
    const content = '{"total":3}'
    const delivery = plan('创建 report.json，内容必须与上周业务一致。')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    await writeFile(absolutePath('report.json'), content)
    const writes = new Map([[absolutePath('report.json'), digest(content)]])
    const { checks } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(checks[0]).toMatchObject({
      status: 'unverified', formatStatus: 'pass', evidence: { change: 'created', write: 'verified' },
      requirements: [expect.objectContaining({ status: 'unverified', requirement: expect.stringContaining('上周业务一致') })],
    })
  })

  it('cannot verify an update baseline when the original file exceeded its size limit', async () => {
    await writeFile(absolutePath('report.json'), Buffer.alloc(MAX_DELIVERY_FILE_BYTES + 1, 65))
    const delivery = plan('更新 report.json')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    expect(baseline.files.get('report.json')).toEqual({ status: 'unavailable' })
    const content = '{"total":2}'
    await writeFile(absolutePath('report.json'), content)
    const writes = new Map([[absolutePath('report.json'), digest(content)]])
    const { checks } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(checks[0]).toMatchObject({
      status: 'unverified', formatStatus: 'pass', evidence: { change: 'unverified', write: 'verified' },
    })
  })

  it('distinguishes invalid syntax, unreadable data, and a missing file on verification', async () => {
    await writeFile(absolutePath('invalid.json'), '{"total":')
    await mkdir(absolutePath('directory.txt'))
    const delivery = plan('验证 invalid.json、directory.txt 和 absent.md')
    const { checks } = await checkFileDelivery(workspace, delivery, undefined, new Map(), signal)
    expect(checks).toMatchObject([
      { path: 'invalid.json', status: 'fail', formatStatus: 'fail', sha256: expect.any(String), reason: 'JSON 语法无效。' },
      { path: 'directory.txt', status: 'unverified', formatStatus: 'unverified', reason: expect.any(String) },
      { path: 'absent.md', status: 'fail', formatStatus: 'fail', reason: '文件不存在。' },
    ])
    const aborted = AbortSignal.abort()
    await expect(captureFileDeliveryBaseline(workspace, delivery, aborted)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(checkFileDelivery(workspace, delivery, undefined, new Map(), aborted)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('invalidates the receipt when the workspace is replaced at the same path after intake', async () => {
    await writeFile(absolutePath('report.json'), '{"old":true}')
    const delivery = plan('更新 report.json')
    const baseline = await captureFileDeliveryBaseline(workspace, delivery, signal)
    await rename(workspace.rootPath, path.join(fixture, 'old-workspace'))
    await mkdir(workspace.rootPath)
    const content = '{"fresh":true}'
    await writeFile(absolutePath('report.json'), content)
    const writes = new Map([[absolutePath('report.json'), digest(content)]])
    const { checks, root } = await checkFileDelivery(workspace, delivery, baseline, writes, signal)
    expect(root).toBeUndefined()
    expect(checks[0]).toMatchObject({
      status: 'unverified', formatStatus: 'unverified', evidence: { change: 'unverified', write: 'unverified' },
      reason: '工作目录在执行或检查期间发生变化。',
    })
    expect(checks[0].sha256).toBeUndefined()
    expect(snapshots.deliveryWorkspaceIdentityMatches(workspace, baseline.root!)).toBe(false)
  })

  it('leaves the result unverified when the file changes between completion captures', async () => {
    const capture = snapshots.captureDeliverySnapshotsWithRoot
    vi.spyOn(snapshots, 'captureDeliverySnapshotsWithRoot').mockImplementationOnce(async (...args) => {
      const captured = await capture(...args)
      await writeFile(absolutePath('report.json'), '{"fresh":true}')
      return captured
    })
    await writeFile(absolutePath('report.json'), '{"fresh":false}')
    const { checks } = await checkFileDelivery(workspace, plan('验证 report.json'), undefined, new Map(), signal)
    expect(checks[0]).toMatchObject({
      path: 'report.json', status: 'unverified', formatStatus: 'unverified', reason: '文件在检查期间发生变化。',
    })
    expect(checks[0].sha256).toBeUndefined()
  })

  it('rejects completion observations from different directories even if their file bytes match', async () => {
    const capture = snapshots.captureDeliverySnapshotsWithRoot
    const content = '{"total":5}'
    vi.spyOn(snapshots, 'captureDeliverySnapshotsWithRoot').mockImplementationOnce(async (...args) => {
      const captured = await capture(...args)
      await rename(workspace.rootPath, path.join(fixture, 'earlier-workspace'))
      await mkdir(workspace.rootPath)
      await writeFile(absolutePath('report.json'), content)
      return captured
    })
    await writeFile(absolutePath('report.json'), content)
    const { checks, root } = await checkFileDelivery(workspace, plan('验证 report.json'), undefined, new Map(), signal)
    expect(checks[0]).toMatchObject({ status: 'unverified', reason: '工作目录在执行或检查期间发生变化。' })
    expect(root).toBeUndefined()
  })
})
