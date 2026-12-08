import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FileDeliveryPlan } from './file-delivery-plan'
import { IsolatedDeliveryCorrection } from './isolated-delivery-correction'
import type { IsolatedSource } from './isolated-source'
import { IsolatedWorkerCleanupError, startIsolatedWorker } from './isolated-worker'
import type { IsolatedSnapshot } from './isolated-workspace-types'

vi.mock('./isolated-worker', async importOriginal => ({
  ...await importOriginal<typeof import('./isolated-worker')>(), startIsolatedWorker: vi.fn(),
}))

const source: IsolatedSource = {
  workspaceId: 'ws', conversationId: 'conversation', root: '/project', directories: {}, identities: {}, files: [],
}
const plan: FileDeliveryPlan = { intent: 'create', targets: [{ path: 'draft.json', format: 'json' }], requirements: [] }
const signal = new AbortController().signal
const file = (path: string, text: string, mode = 0o644) => ({ path, mode, bytes: Buffer.from(text) })
const draft = { files: [file('draft.json', '{'), file('other.txt', 'same')] }
const good = file('draft.json', '{"ok":true}')

beforeEach(() => { vi.mocked(startIsolatedWorker).mockReset() })

async function attempt(next: IsolatedSnapshot, confirm = true) {
  const worker = { execute: vi.fn().mockResolvedValue({ ok: true, value: {} }), seal: vi.fn().mockResolvedValue(next),
    close: vi.fn().mockResolvedValue(undefined) }
  vi.mocked(startIsolatedWorker).mockResolvedValue(worker)
  const correction = new IsolatedDeliveryCorrection(source, plan, async () => draft, signal)
  const action = await correction.prepare()
  if (!action || !('executeBash' in action)) throw new Error('Expected a Bash correction')
  expect(startIsolatedWorker).not.toHaveBeenCalled()
  await action.executeBash({ command: 'true' }, signal)
  if (confirm) action.confirmBatch()
  const selected = await correction.select(draft)
  await correction.close()
  expect(worker.close).toHaveBeenCalledOnce()
  expect(startIsolatedWorker).toHaveBeenCalledExactlyOnceWith(draft.files, signal)
  return selected
}

describe('isolated Bash delivery correction', () => {
  it('accepts a validated update with the same paths, modes and other file bytes', async () => {
    const fixed = { files: [draft.files[1], good] }
    expect(await attempt(fixed)).toBe(fixed)
  })

  it.each([
    ['other file changed', { files: [good, file('other.txt', 'different')] }],
    ['target mode changed', { files: [file('draft.json', '{}', 0o755), draft.files[1]] }],
    ['other mode changed', { files: [good, file('other.txt', 'same', 0o600)] }],
    ['other file renamed', { files: [good, file('different.txt', 'same')] }],
    ['extra file', { files: [good, draft.files[1], file('extra.txt', 'extra')] }],
    ['missing file', { files: [good] }],
    ['target remains invalid', { files: [file('draft.json', '['), draft.files[1]] }],
    ['unsealable path', { files: [good, draft.files[1]], unsupported: ['empty-directory'] }],
  ] as const)('retains the exact draft when %s', async (_case, next) => {
    expect(await attempt({ ...next, files: [...next.files] } as IsolatedSnapshot)).toBe(draft)
  })

  it('retains the draft after a partially admitted or failed command batch', async () => {
    expect(await attempt({ files: [good, draft.files[1]] }, false)).toBe(draft)
  })

  it('keeps the draft without starting a worker if the optional model request yields no commands', async () => {
    const correction = new IsolatedDeliveryCorrection(source, plan, async () => draft, signal)
    expect(await correction.prepare()).toBeDefined()
    expect(await correction.select(draft)).toBe(draft)
    await correction.close()
    expect(startIsolatedWorker).not.toHaveBeenCalled()
  })

  it('keeps the draft and does not retry a recoverable worker startup failure', async () => {
    vi.mocked(startIsolatedWorker).mockRejectedValue(new Error('Worker offline'))
    const correction = new IsolatedDeliveryCorrection(source, plan, async () => draft, signal)
    const action = await correction.prepare()
    if (!action || !('executeBash' in action)) throw new Error('Expected a Bash correction')
    expect(await action.executeBash({}, signal)).toMatchObject({ ok: false })
    expect(await action.executeBash({}, signal)).toMatchObject({ ok: false })
    expect(await correction.select(draft)).toBe(draft)
    await correction.close()
    expect(startIsolatedWorker).toHaveBeenCalledOnce()
  })

  it('skips corrections for an ambiguous draft or a verify-only request', async () => {
    const alias = { files: [...draft.files, file('OTHER.txt', 'conflict')] }
    expect(await new IsolatedDeliveryCorrection(source, plan, async () => alias, signal).prepare()).toBeUndefined()
    const readDraft = vi.fn()
    expect(await new IsolatedDeliveryCorrection(source, { ...plan, intent: 'verify' }, readDraft, signal).prepare()).toBeUndefined()
    expect(readDraft).not.toHaveBeenCalled()
    expect(startIsolatedWorker).not.toHaveBeenCalled()
  })

  it('fails closed on uncertain cleanup and propagates cancellation', async () => {
    const abort = new AbortController()
    const correction = new IsolatedDeliveryCorrection(source, plan, async () => draft, abort.signal)
    const action = await correction.prepare()
    if (!action || !('executeBash' in action)) throw new Error('Expected a Bash correction')
    vi.mocked(startIsolatedWorker).mockRejectedValue(new IsolatedWorkerCleanupError('Cleanup failed'))
    await expect(action.executeBash({}, abort.signal)).rejects.toThrow('Cleanup failed')
    abort.abort(new Error('Cancelled'))
    await expect(action.executeBash({}, abort.signal)).rejects.toThrow('Cancelled')
  })
})
