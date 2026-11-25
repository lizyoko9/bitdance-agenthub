import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ToolContext, ToolResult } from './types'

type Pipe = 'stdout' | 'stderr'
type Coverage = { bytes: number; sha256: string; complete: boolean }
type Receipt = {
  status: 'complete' | 'partial' | 'unavailable'
  archiveId?: string
  expiresAt?: number
  streams?: Record<Pipe, Coverage>
}
type ReadableReceipt = Receipt & { archiveId: string; expiresAt: number; streams: Record<Pipe, Coverage> }
type BashValue = {
  output: string; stdout: string; stderr: string; exitCode: number | null
  timedOut: boolean; aborted: boolean; isError: boolean; status: string
  failure?: { kind: string }; truncated: boolean; outputArchive?: Receipt
}
type ReadValue = Coverage & {
  archiveId: string; stream: Pipe; offsetBytes: number; nextOffsetBytes: number | null; content: string
}
type SearchValue = Coverage & {
  archiveId: string; stream: Pipe; matches: { offsetBytes: number }[]; nextOffsetBytes: number | null
}

let directory: string
let workspacePath: string
let client: typeof import('@/db/client')
let bash: typeof import('./bash').executeBashCommand
let reader: typeof import('./read-bash-output').readBashOutputTool
let store: typeof import('./bash-output-archive')
let clearEvidence: typeof import('../dispatch-run-evidence').clearRunToolEvidence
let conversationId: string
let otherConversationId: string
let agentId: string
let serial = 0
const runIds: string[] = []
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const hourMs = 60 * 60_000

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'agenthub-bash-output-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', directory)
  if (process.platform !== 'win32') vi.stubEnv('SHELL', '/bin/sh')
  const [{ createCustomAgent }, { createConversation }, { getWorkspaceForConversation }] = await Promise.all([
    import('../agent-service'), import('../conversation-service'), import('../fs-service'),
  ])
  ;[client, { executeBashCommand: bash }, { readBashOutputTool: reader }, store,
    { clearRunToolEvidence: clearEvidence }] = await Promise.all([
    import('@/db/client'), import('./bash'), import('./read-bash-output'),
    import('./bash-output-archive'), import('../dispatch-run-evidence'),
  ])
  const agent = await createCustomAgent({
    name: 'Offline Bash archive edge cases', avatar: 'B', description: 'Local child processes only',
    capabilities: [], systemPrompt: 'No provider is invoked by this test.', modelProvider: 'openai',
    modelId: 'offline-bash-archive', toolNames: ['bash', 'read_bash_output'], skillIds: [], apiKey: null,
  })
  agentId = agent.id
  conversationId = (await createConversation({ mode: 'single', agentIds: [agentId] })).id
  otherConversationId = (await createConversation({ mode: 'single', agentIds: [agentId] })).id
  const workspace = await getWorkspaceForConversation(conversationId)
  if (!workspace) throw new Error('Missing synthetic Bash workspace')
  workspacePath = workspace.rootPath
})

afterEach(() => {
  vi.restoreAllMocks()
  if (conversationId) store?.deleteBashOutputArchives(conversationId)
  for (const runId of runIds.splice(0)) clearEvidence?.(runId)
})

afterAll(() => {
  client?.sqlite.close()
  vi.unstubAllEnvs()
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function context(enabled = true, signal = new AbortController().signal): ToolContext {
  const runId = `bash-output-edge-${++serial}`
  runIds.push(runId)
  return { conversationId, agentId, runId, workspacePath, abortSignal: signal,
    bashOutputArchiveEnabled: enabled }
}

function value<T>(result: ToolResult): T {
  expect(result.ok, result.ok ? undefined : result.error).toBe(true)
  if (!result.ok) throw new Error(result.error)
  return result.value as T
}

function readable(receipt: Receipt | undefined): ReadableReceipt {
  expect(receipt).toMatchObject({ archiveId: expect.stringMatching(/^bao_/),
    expiresAt: expect.any(Number), streams: { stdout: expect.any(Object), stderr: expect.any(Object) } })
  return receipt as ReadableReceipt
}

function unavailable(result: ToolResult) {
  expect(result.ok).toBe(false)
  expect(result).not.toHaveProperty('value')
  expect(JSON.stringify(result)).not.toContain('ARCHIVED_PRIVATE_PHRASE')
  expect(JSON.stringify(result)).not.toContain(directory)
}

function fixture(source: string): string {
  const file = `emit-${++serial}.cjs`
  writeFileSync(path.join(workspacePath, file), source)
  const quote = (text: string) => process.platform === 'win32'
    ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`
  return `${process.platform === 'win32' ? '& ' : ''}${quote(process.execPath)} ${quote(file)}`
}

function saved(stdout: Buffer | string, stderr: Buffer | string = '', owner = conversationId): ReadableReceipt {
  const writer = store.createBashOutputArchive(owner)
  if (!writer) throw new Error('Synthetic archive reservation failed')
  writer.write('stdout', typeof stdout === 'string' ? Buffer.from(stdout) : stdout)
  writer.write('stderr', typeof stderr === 'string' ? Buffer.from(stderr) : stderr)
  return readable(writer.finish({ stdout: true, stderr: true }, false))
}

function unfinishedReservation(archiveRoot: string, owner: string, createdAt: number): string {
  const archiveId = `bao_${randomUUID()}`
  const filename = path.join(archiveRoot, owner, archiveId)
  mkdirSync(filename, { recursive: true })
  writeFileSync(path.join(filename, 'reservation.json'), JSON.stringify({
    version: 1, archiveId, conversationId: owner, createdAt, expiresAt: createdAt + 24 * hourMs,
  }))
  return filename
}

async function rawArchive(archiveId: string, stream: Pipe): Promise<Buffer> {
  const opened = await store.openBashOutputArchive(conversationId, archiveId, stream)
  if (!opened) throw new Error('Synthetic archive could not be opened')
  try {
    const output = Buffer.alloc(opened.bytes)
    let offset = 0
    while (offset < output.length) {
      const { bytesRead } = await opened.handle.read(output, offset, Math.min(65_536, output.length - offset), offset)
      if (!bytesRead) throw new Error('Archive ended before its declared byte extent')
      offset += bytesRead
    }
    expect(digest(output)).toBe(opened.sha256)
    return output
  } finally {
    await opened.handle.close()
  }
}

describe('native Bash output archives and scoped reads', () => {
  it('keeps a failed command and bounded preview while archiving raw late diagnostics', async () => {
    const query = '中😀CROSS_BOUNDARY'
    const offset = 65_533
    const stdout = Buffer.concat([Buffer.alloc(offset, 0x78), Buffer.from(query),
      Buffer.alloc(210_000, 0x79), Buffer.from([0xff, 0xfe])])
    const stderr = Buffer.from('LATE_STDERR_DIAGNOSTIC: exit 23\n')
    const command = fixture(`const out=Buffer.from(${JSON.stringify(stdout.toString('base64'))},'base64');
      const err=Buffer.from(${JSON.stringify(stderr.toString('base64'))},'base64');
      process.stdout.write(out,()=>process.stderr.write(err,()=>{process.exitCode=23}));`)
    const ctx = context()
    const result = await bash({ command }, ctx)
    const actual = value<BashValue>(result)
    expect(result).toMatchObject({ ok: true, isError: true })
    expect(actual).toMatchObject({ exitCode: 23, timedOut: false, aborted: false, isError: true,
      status: 'failed', failure: { kind: 'nonzero_exit' }, truncated: true })
    expect(actual.output).not.toContain('LATE_STDERR_DIAGNOSTIC')
    expect(actual.stdout.length + actual.stderr.length).toBeLessThanOrEqual(10_000)
    const receipt = readable(actual.outputArchive)
    expect(receipt.status).toBe('complete')
    for (const [stream, bytes] of [['stdout', stdout], ['stderr', stderr]] as const) {
      expect(receipt.streams[stream]).toEqual({ bytes: bytes.length, sha256: digest(bytes), complete: true })
      expect((await rawArchive(receipt.archiveId, stream)).equals(bytes)).toBe(true)
    }
    const found = value<SearchValue>(await reader.handler({ archiveId: receipt.archiveId,
      stream: 'stdout', action: 'search', query }, ctx))
    expect(found.matches).toEqual([{ offsetBytes: offset }])
    const read = value<ReadValue>(await reader.handler({ archiveId: receipt.archiveId,
      stream: 'stderr', action: 'read', maxBytes: 4096 }, ctx))
    expect(read).toMatchObject({ content: stderr.toString('utf8'), complete: true, offsetBytes: 0,
      nextOffsetBytes: null, bytes: stderr.length, sha256: digest(stderr) })
  })

  it('preserves small results and releases their slots for a later truncated command', async () => {
    const command = fixture("process.stdout.write('native-small-output\\n')")
    const legacy = value<BashValue>(await bash({ command }, context(false)))
    expect(legacy).not.toHaveProperty('outputArchive')
    for (let index = 0; index < 16; index++) {
      expect(value<BashValue>(await bash({ command }, context()))).toEqual(legacy)
    }
    const shortFailure = value<BashValue>(await bash({
      command: fixture("process.stderr.write('short failure'); process.exitCode = 23;"),
    }, context()))
    expect(shortFailure).toMatchObject({ exitCode: 23, isError: true, stderr: 'short failure', truncated: false })
    expect(shortFailure).not.toHaveProperty('outputArchive')
    const longCommand = fixture("process.stdout.write('x'.repeat(12_000)); process.exitCode = 23;")
    const longFailure = value<BashValue>(await bash({ command: longCommand }, context()))
    expect(longFailure).toMatchObject({ exitCode: 23, isError: true, truncated: true })
    expect(readable(longFailure.outputArchive).status).toBe('complete')

    const rejected = await bash({ command, cwd: '..' }, context())
    expect(rejected.ok).toBe(false)
    expect(rejected).not.toHaveProperty('outputArchive')
  })

  it('enforces the context flag, conversation, ID and expiry without disclosing content', async () => {
    const receipt = saved('ARCHIVED_PRIVATE_PHRASE')
    const args = { archiveId: receipt.archiveId, stream: 'stdout', action: 'read' }
    unavailable(await reader.handler(args, context(false)))
    const withoutFlag = context()
    delete withoutFlag.bashOutputArchiveEnabled
    unavailable(await reader.handler(args, withoutFlag))
    unavailable(await reader.handler(args, { ...context(), conversationId: otherConversationId }))
    unavailable(await reader.handler({ ...args, archiveId: '../../stdout' }, context()))
    vi.spyOn(Date, 'now').mockReturnValue(receipt.expiresAt + 1)
    unavailable(await reader.handler(args, context()))
  })

  it('reads UTF-8 display ranges and continues literal searches by byte offsets', async () => {
    const source = Buffer.concat([Buffer.from('A中😀Z needle gap needle end'), Buffer.from([0xff]), Buffer.from('tail')])
    const receipt = saved(source)
    const base = { archiveId: receipt.archiveId, stream: 'stdout' }
    const first = value<ReadValue>(await reader.handler({ ...base, action: 'read', maxBytes: 4 }, context()))
    expect(first).toMatchObject({ content: 'A中', offsetBytes: 0, nextOffsetBytes: 4, bytes: source.length,
      sha256: digest(source), complete: true })
    const emoji = value<ReadValue>(await reader.handler({ ...base, action: 'read', offsetBytes: 4, maxBytes: 4 }, context()))
    expect(emoji.content).toBe('😀')
    const invalid = value<ReadValue>(await reader.handler({ ...base, action: 'read',
      offsetBytes: source.indexOf(0xff), maxBytes: 4 }, context()))
    expect(invalid.content).toContain('\uFFFD')
    const found = value<SearchValue>(await reader.handler({ ...base, action: 'search', query: 'needle', limit: 1 }, context()))
    expect(found.matches).toEqual([{ offsetBytes: source.indexOf('needle') }])
    expect(found.nextOffsetBytes).toBeGreaterThan(found.matches[0].offsetBytes)
    const next = value<SearchValue>(await reader.handler({ ...base, action: 'search', query: 'needle',
      limit: 1, offsetBytes: found.nextOffsetBytes }, context()))
    expect(next.matches).toEqual([{ offsetBytes: source.indexOf('needle', found.matches[0].offsetBytes + 1) }])
    for (const args of [
      { ...base, action: 'read', maxBytes: 4097 }, { ...base, action: 'read', maxBytes: 3 },
      { ...base, action: 'read', offsetBytes: source.length + 1 },
      { ...base, action: 'search', query: '中'.repeat(86) },
      { ...base, action: 'search', query: 'needle', limit: 21 },
    ]) unavailable(await reader.handler(args, context()))
  })

  it('does not return content when cancelled before or during the asynchronous open', async () => {
    const receipt = saved('ARCHIVED_PRIVATE_PHRASE')
    const args = { archiveId: receipt.archiveId, stream: 'stdout', action: 'read' }
    const before = new AbortController()
    before.abort()
    unavailable(await reader.handler(args, context(true, before.signal)))
    const during = new AbortController()
    const operation = reader.handler(args, context(true, during.signal))
    during.abort()
    unavailable(await operation)
  })

  it.each(['symlink', 'directory'])('refuses an archive pipe replaced with a %s', async kind => {
    const receipt = saved('original output')
    const filename = path.join(directory, 'bash-output-archives', conversationId, receipt.archiveId, 'stdout.bin')
    const target = path.join(directory, `outside-archive-${++serial}.txt`)
    writeFileSync(target, 'ARCHIVED_PRIVATE_PHRASE')
    rmSync(filename)
    if (kind === 'symlink') symlinkSync(target, filename)
    else mkdirSync(filename)
    try {
      unavailable(await reader.handler({ archiveId: receipt.archiveId, stream: 'stdout', action: 'read' }, context()))
      expect(readFileSync(target, 'utf8')).toBe('ARCHIVED_PRIVATE_PHRASE')
    } finally {
      rmSync(filename, { recursive: true, force: true })
      writeFileSync(filename, '')
    }
  })

  it('bounds active reservations and reclaims expired unfinished slots on the next creation', async () => {
    const writers = Array.from({ length: 16 }, () => store.createBashOutputArchive(conversationId))
    try {
      expect(writers.every(Boolean)).toBe(true)
      expect(store.createBashOutputArchive(conversationId)).toBeNull()
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60_000)
      const replacement = store.createBashOutputArchive(conversationId)
      expect(replacement).not.toBeNull()
      replacement?.discard()
    } finally {
      for (const writer of writers) writer?.discard()
    }
  })

  it('sweeps expired files from an idle conversation and preserves live and unsafe paths', () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now - 25 * hourMs)
    const archiveRoot = path.join(directory, 'bash-output-archives')
    const expired = saved('stale output', '', otherConversationId)
    const expiredPath = path.join(archiveRoot, otherConversationId, expired.archiveId)
    const outsideRoot = mkdtempSync(path.join(directory, 'outside-archive-sweep-'))
    const outside = unfinishedReservation(outsideRoot, 'linked-conversation', now - 25 * hourMs)
    const linked = path.join(archiveRoot, 'linked-conversation')
    symlinkSync(path.join(outsideRoot, 'linked-conversation'), linked, 'junction')

    clock.mockReturnValue(now - 2 * hourMs)
    const live = saved('live output')
    const livePath = path.join(archiveRoot, conversationId, live.archiveId)
    const active = store.createBashOutputArchive(conversationId)
    if (!active) throw new Error('Could not create a live synthetic reservation')
    clock.mockReturnValue(now)

    try {
      expect(existsSync(expiredPath)).toBe(true)
      store.sweepExpiredBashOutputArchives()
      expect(existsSync(expiredPath)).toBe(false)
      expect(readFileSync(path.join(livePath, 'stdout.bin'), 'utf8')).toBe('live output')
      expect(existsSync(path.join(outside, 'reservation.json'))).toBe(true)
      expect(existsSync(linked)).toBe(true)
      active.write('stdout', Buffer.from('still capturing'))
      const receipt = readable(active.finish({ stdout: true, stderr: true }, false))
      expect(receipt.streams.stdout).toEqual({ bytes: 15, sha256: digest('still capturing'), complete: true })
    } finally {
      active.discard()
      store.deleteBashOutputArchives(otherConversationId)
      rmSync(linked)
      rmSync(outsideRoot, { recursive: true, force: true })
    }
  })

  it('enforces the instance quota across conversations and reclaims an expired reservation on admission', async () => {
    const now = Date.now()
    const archiveRoot = path.join(directory, 'bash-output-archives')
    const owners = Array.from({ length: 8 }, (_, index) => `quota-fixture-${index}`)
    const expiredNext = unfinishedReservation(archiveRoot, owners[0], now - 23 * hourMs)
    for (let index = 1; index < 127; index++) {
      unfinishedReservation(archiveRoot, owners[Math.floor(index / 16)], now)
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const active = store.createBashOutputArchive(otherConversationId)
    if (!active) throw new Error('Could not fill the instance quota with synthetic reservations')

    try {
      const command = fixture("process.stdout.write('x'.repeat(12_000)); process.exitCode = 23;")
      const blocked = value<BashValue>(await bash({ command }, context()))
      expect(blocked).toMatchObject({ exitCode: 23, isError: true, status: 'failed', truncated: true,
        outputArchive: { status: 'unavailable', reasons: ['archive_storage_quota_exhausted'] } })
      expect(blocked.outputArchive).not.toHaveProperty('archiveId')
      expect(existsSync(expiredNext)).toBe(true)

      clock.mockReturnValue(now + 2 * hourMs)
      const admitted = value<BashValue>(await bash({ command }, context()))
      expect(admitted).toMatchObject({ exitCode: 23, isError: true, status: 'failed', truncated: true })
      expect(readable(admitted.outputArchive).status).toBe('complete')
      expect(existsSync(expiredNext)).toBe(false)

      active.discard()
      for (let index = 0; index < 2; index++) {
        const additional = value<BashValue>(await bash({ command }, context()))
        expect(readable(additional.outputArchive).streams.stdout.bytes).toBe(12_000)
      }
    } finally {
      active.discard()
      for (const owner of owners) store.deleteBashOutputArchives(owner)
      store.deleteBashOutputArchives(otherConversationId)
    }
  })

  it('reserves stderr space even when stdout reaches its archive quota first', async () => {
    const writer = store.createBashOutputArchive(conversationId)
    if (!writer) throw new Error('Synthetic archive reservation failed')
    const maxBytes = 8 * 1024 * 1024
    const reservedBytes = 512 * 1024
    const stdout = Buffer.alloc(maxBytes, 0x61)
    const stderr = Buffer.from('LATE_STDERR_DIAGNOSTIC')
    writer.write('stdout', stdout)
    writer.write('stderr', stderr)
    const receipt = readable(writer.finish({ stdout: true, stderr: true }, false))
    expect(receipt.status).toBe('partial')
    expect(receipt.streams.stdout).toEqual({
      bytes: maxBytes - reservedBytes,
      sha256: digest(stdout.subarray(0, maxBytes - reservedBytes)),
      complete: false,
    })
    expect(receipt.streams.stderr).toEqual({ bytes: stderr.length, sha256: digest(stderr), complete: true })
    const result = await reader.handler({
      archiveId: receipt.archiveId, stream: 'stderr', action: 'read', maxBytes: 512,
    }, context())
    expect(value<ReadValue>(result)).toMatchObject({ content: stderr.toString('utf8'), complete: true })
  })

  it('lets stderr use more than its reserved space under the shared maximum', async () => {
    const writer = store.createBashOutputArchive(conversationId)
    if (!writer) throw new Error('Synthetic archive reservation failed')
    const maxBytes = 8 * 1024 * 1024
    const stderr = Buffer.alloc(1024 * 1024, 0x62)
    writer.write('stderr', stderr)
    writer.write('stdout', Buffer.alloc(maxBytes, 0x61))
    const receipt = readable(writer.finish({ stdout: true, stderr: true }, false))
    expect(receipt.status).toBe('partial')
    expect(receipt.streams.stderr).toEqual({ bytes: stderr.length, sha256: digest(stderr), complete: true })
    expect(receipt.streams.stdout.bytes + receipt.streams.stderr.bytes).toBe(maxBytes)
    expect(receipt.streams.stdout.complete).toBe(false)
  })

  it('keeps the real command outcome when all archive reservation slots are occupied', async () => {
    const writers = Array.from({ length: 16 }, () => store.createBashOutputArchive(conversationId))
    try {
      const actual = value<BashValue>(await bash({ command: fixture("process.stdout.write('still-runs')") }, context()))
      expect(actual).toMatchObject({ exitCode: 0, isError: false, status: 'completed', stdout: 'still-runs',
        truncated: false })
      expect(actual).not.toHaveProperty('outputArchive')
      const long = value<BashValue>(await bash({
        command: fixture("process.stdout.write('x'.repeat(12_000)); process.exitCode = 23;"),
      }, context()))
      expect(long).toMatchObject({ exitCode: 23, isError: true, status: 'failed', truncated: true,
        outputArchive: { status: 'unavailable', reasons: ['archive_reservations_exhausted'] } })
      expect(long.outputArchive).not.toHaveProperty('archiveId')
    } finally {
      for (const writer of writers) writer?.discard()
    }
  })

  it('marks actually interrupted pipes partial without manufacturing unobserved tail bytes', async () => {
    const marker = `child-started-${++serial}`
    const observed = 'PARTIAL_NATIVE_STDERR\n'
    const command = fixture(`const fs=require('node:fs');
      process.stderr.write(${JSON.stringify(observed)},()=>fs.writeFileSync(${JSON.stringify(marker)},'ready'));
      setTimeout(()=>process.stderr.write('UNOBSERVED_FUTURE_TAIL'),30000);`)
    const controller = new AbortController()
    const ctx = context(true, controller.signal)
    const operation = bash({ command, timeoutMs: 5000 }, ctx)
    try {
      await vi.waitFor(() => expect(existsSync(path.join(workspacePath, marker))).toBe(true), { timeout: 2000 })
    } finally {
      controller.abort()
    }
    const actual = value<BashValue>(await operation)
    expect(actual).toMatchObject({ aborted: true, timedOut: false, isError: true, status: 'failed',
      failure: { kind: 'aborted' } })
    const receipt = readable(actual.outputArchive)
    expect(receipt.status).toBe('partial')
    expect(receipt.streams.stderr.complete).toBe(false)
    expect((await rawArchive(receipt.archiveId, 'stderr')).toString('utf8')).toBe(observed)
  })
})
