import { readFileSync } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceRow } from '@/db/schema'

import { MAX_DELIVERY_FILE_BYTES } from './delivery-validation-engine'
import { selectFileDeliveryPlan } from './file-delivery-plan'
import {
  captureIsolatedSource, checkIsolatedFileDelivery, decideIsolatedChangeset, getIsolatedChangeset,
  listIsolatedChangesets, recordIsolatedChangeset,
} from './isolated-changeset'
import type { IsolatedFile } from './isolated-workspace-types'

const converse = 'conversation'
const run = 'run'
let temporary: string
let dataDir: string
let root: string
let workspace: WorkspaceRow

function file(relative: string, text: string, mode = 0o644): IsolatedFile {
  return { path: relative, bytes: Buffer.from(text), mode }
}

function journalPath(): string {
  return path.join(dataDir, 'isolated-changesets', converse, run, 'journal.json')
}

async function record(files: IsolatedFile[], unsupported?: string[]) {
  const source = await captureIsolatedSource(workspace)
  return recordIsolatedChangeset({ conversationId: converse, runId: run, source, snapshot: { files, unsupported } })
}

function decide(digest: string, decision: 'apply' | 'reject' = 'apply', extra: {
  workspace?: WorkspaceRow
  authorize?: () => boolean
} = {}) {
  return decideIsolatedChangeset({ conversationId: converse, runId: run, digest, decision, workspace, ...extra })
}

describe.skipIf(process.platform === 'win32')('Isolated source changesets', () => {
  beforeEach(async () => {
    temporary = await mkdtemp(path.join(tmpdir(), 'agenthub-isolated-changeset-'))
    root = path.join(temporary, 'project')
    dataDir = path.join(temporary, 'app-data')
    await mkdir(root)
    workspace = { id: 'workspace', conversationId: converse, mode: 'local', boundPath: root, rootPath: root, createdAt: 0 }
    vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
    await writeFile(path.join(root, 'readme.md'), 'Initial original\n')
    await chmod(path.join(root, 'readme.md'), 0o644)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(temporary, { recursive: true, force: true })
  })

  it('captures current ordinary edits, excludes protected files, and rejects filesystem aliases', async () => {
    await writeFile(path.join(root, 'readme.md'), 'Uncommitted local work')
    await writeFile(path.join(root, '.env.local'), 'excluded marker')
    await mkdir(path.join(root, '.git'))
    await writeFile(path.join(root, '.git', 'metadata'), 'excluded marker')
    await mkdir(path.join(root, 'node_modules'))
    await writeFile(path.join(root, 'node_modules', 'dependency'), 'excluded marker')
    const nested = path.join(root, 'app-home')
    await mkdir(nested)
    await writeFile(path.join(nested, 'private'), 'excluded marker')
    vi.stubEnv('AGENTHUB_DATA_DIR', nested)
    const source = await captureIsolatedSource(workspace)
    expect(source.files.map(entry => [entry.path, entry.bytes.toString()])).toEqual([['readme.md', 'Uncommitted local work']])
    const external = path.join(temporary, 'outside.dat')
    await writeFile(external, 'Synthetic outside file')
    await symlink(external, path.join(root, 'link.dat'))
    await expect(captureIsolatedSource(workspace)).rejects.toThrow(/link\.dat.*regular/u)
    await rm(path.join(root, 'link.dat'))
    await link(external, path.join(root, 'hard.dat'))
    await expect(captureIsolatedSource(workspace)).rejects.toThrow(/hard\.dat.*singly linked/u)
  })

  it('freezes exact bytes, previews one selected file, and makes repeated apply idempotent', async () => {
    const next = file('readme.md', 'New text 🌱\n')
    const review = await record([file('src/added.txt', 'Added\n'), next])
    expect(review?.status).toBe('pending')
    expect(review?.changes).toMatchObject([{ path: 'readme.md', newText: null }, { path: 'src/added.txt', newText: null }])
    expect(await getIsolatedChangeset('other-conversation', run)).toBeNull()
    expect((await listIsolatedChangesets(converse))[0].changes[0]).not.toHaveProperty('oldText')
    const view = await getIsolatedChangeset(converse, run, 'readme.md')
    expect(view?.changes[0]).toMatchObject({ oldText: 'Initial original\n', newText: 'New text 🌱\n' })
    expect(view?.changes[1].newText).toBeNull()
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Initial original\n')
    await expect(decide('wrong-digest')).rejects.toThrow(/digest/u)
    next.bytes.fill(0)
    const results = await Promise.all([decide(review!.digest), decide(review!.digest)])
    expect(results.map(result => result.status)).toEqual(['applied', 'applied'])
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('New text 🌱\n')
    expect(await readFile(path.join(root, 'src/added.txt'), 'utf8')).toBe('Added\n')
    const journal = JSON.parse(await readFile(journalPath(), 'utf8'))
    expect(journal.appliedPaths).toEqual(['readme.md', 'src/added.txt'])
    await writeFile(path.join(root, 'readme.md'), 'An editor worked after apply')
    expect((await decide(review!.digest)).status).toBe('applied')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('An editor worked after apply')
  })

  it('checks the staged candidate and records application separately', async () => {
    const relative = 'report.json'
    const original = '{"week":"W47"}'
    await writeFile(path.join(root, relative), original)
    const source = await captureIsolatedSource(workspace)
    const plan = selectFileDeliveryPlan('请更新 report.json，week 必须等于 `W48`。')!
    const signal = new AbortController().signal
    const snapshot = { files: [...source.files.filter(entry => entry.path !== relative), file(relative, '{"week":"W48"}')] }
    const [check] = checkIsolatedFileDelivery(source, snapshot, plan, signal)
    expect(check).toMatchObject({ status: 'pass', requirements: [{ status: 'pass', observed: '"W48"' }],
      evidence: { intent: 'update', change: 'changed', write: 'verified' } })
    const review = await recordIsolatedChangeset({ conversationId: converse, runId: run, source, snapshot })
    expect(review).toMatchObject({ status: 'pending', changes: [{ path: relative, newSha256: check.sha256 }] })
    expect(await readFile(path.join(root, relative), 'utf8')).toBe(original)

    const applied = await decide(review!.digest)
    expect(applied.status).toBe('applied')
    expect(await readFile(path.join(root, relative), 'utf8')).toBe('{"week":"W48"}')
  })

  it('distinguishes stale production, a failed requirement, and read-only verification', async () => {
    await writeFile(path.join(root, 'report.json'), '{"week":"W47"}')
    const source = await captureIsolatedSource(workspace)
    const signal = new AbortController().signal
    const update = selectFileDeliveryPlan('请更新 report.json，week 必须等于 `W48`。')!
    const verify = selectFileDeliveryPlan('验证 report.json，week 必须等于 `W47`。')!
    expect(checkIsolatedFileDelivery(source, { files: source.files }, update, signal)[0]).toMatchObject({
      status: 'fail', evidence: { change: 'unchanged', write: 'unverified' },
    })
    expect(checkIsolatedFileDelivery(source, { files: [file('report.json', '{"week":"W46"}')] }, update, signal)[0])
      .toMatchObject({ status: 'fail', evidence: { change: 'changed', write: 'verified' }, requirements: [{ status: 'fail' }] })
    expect(checkIsolatedFileDelivery(source, { files: source.files }, verify, signal)[0]).toMatchObject({
      status: 'pass', evidence: { change: 'not_required', write: 'not_required' },
    })
  })

  it('cannot certify an ambiguous, unsupported, oversized or non-text candidate', async () => {
    const source = await captureIsolatedSource(workspace)
    const target = 'out/report.json'
    const plan = selectFileDeliveryPlan(`生成 ${target}`)!
    const candidate = file(target, '{}')
    const signal = new AbortController().signal
    for (const snapshot of [
      { files: [candidate, file('Out/unrelated.txt', 'alias parent')] },
      { files: [file('Out/unrelated.txt', 'alias parent'), candidate] },
      { files: [candidate], unsupported: ['out'] },
      { files: [candidate], unsupported: ['OUT/unrelated.txt'] },
      { files: [file(target, ' '.repeat(MAX_DELIVERY_FILE_BYTES + 1))] },
      { files: [{ path: target, mode: 0o644, bytes: Buffer.from([0, 255]) }] },
    ]) {
      expect(checkIsolatedFileDelivery(source, snapshot, plan, signal)[0]).toMatchObject({
        status: 'unverified', evidence: { change: 'unverified', write: 'unverified' },
      })
    }
  })

  it('returns no review for an unchanged snapshot and never writes the source after rejection', async () => {
    expect(await record([file('readme.md', 'Initial original\n')])).toBeNull()
    const review = await record([file('readme.md', 'Edit\n')])
    expect((await decide(review!.digest, 'reject')).status).toBe('rejected')
    expect((await decide(review!.digest)).status).toBe('rejected')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Initial original\n')
  })

  it('shows deletions, nontext, changed modes, and worker-unavailable changes together and never applies them', async () => {
    await writeFile(path.join(root, 'script.sh'), 'echo hello\n')
    await chmod(path.join(root, 'script.sh'), 0o755)
    const review = await record([
      file('script.sh', 'echo hello\n'),
      { path: 'binary.dat', bytes: Buffer.from([0, 255]), mode: 0o644 },
      file('ordinary.txt', 'valid text'),
    ], ['unable'])
    expect(review?.status).toBe('unsupported')
    expect(review?.changes.map(change => [change.path, change.kind])).toEqual([
      ['binary.dat', 'unsupported'], ['ordinary.txt', 'added'], ['readme.md', 'deleted'],
      ['script.sh', 'unsupported'], ['unable', 'unsupported'],
    ])
    expect((await decide(review!.digest)).status).toBe('unsupported')
    await expect(readFile(path.join(root, 'ordinary.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('detects conflicts in later files before mutating earlier files', async () => {
    const review = await record([file('readme.md', 'Edit\n'), file('z.txt', 'New file\n')])
    await writeFile(path.join(root, 'z.txt'), 'An editor created this file')
    expect((await decide(review!.digest)).status).toBe('conflict')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Initial original\n')
    expect(await readFile(path.join(root, 'z.txt'), 'utf8')).toBe('An editor created this file')
  })

  it('requires the same source root identity, even at the original bound pathname', async () => {
    const review = await record([file('readme.md', 'Edit\n')])
    const previous = `${root}-previous`
    await rename(root, previous)
    await mkdir(root)
    await writeFile(path.join(root, 'readme.md'), 'Initial original\n')
    expect((await decide(review!.digest)).status).toBe('conflict')
    expect(await readFile(path.join(previous, 'readme.md'), 'utf8')).toBe('Initial original\n')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Initial original\n')
  })

  it('retains truthful recovery evidence after a later apply boundary fails', async () => {
    const review = await record([file('readme.md', 'Edit\n'), file('z.txt', 'Later edit\n')])
    const authorize = () => JSON.parse(readFileSync(journalPath(), 'utf8')).appliedPaths.length === 0
    expect((await decide(review!.digest, 'apply', { authorize })).status).toBe('recovery_required')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Edit\n')
    await expect(readFile(path.join(root, 'z.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(path.join(root, 'readme.md'), 'Newer edit\n')
    expect((await decide(review!.digest)).status).toBe('recovery_required')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Newer edit\n')
  })

  it('reports a crashed apply as recovery required and never blindly replays it', async () => {
    const review = await record([file('readme.md', 'Proposed\n')])
    await writeFile(journalPath(), JSON.stringify({ digest: review!.digest, status: 'applying', appliedPaths: [], currentPath: 'readme.md' }))
    await writeFile(path.join(root, 'readme.md'), 'Edited after the crash\n')
    const rebuilt = await getIsolatedChangeset(converse, run)
    expect(rebuilt).toMatchObject({ status: 'recovery_required', error: expect.stringContaining('readme.md') })
    expect((await decide(review!.digest)).status).toBe('recovery_required')
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('Edited after the crash\n')
  })
})
