import { createHash, randomUUID, type Hash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readdirSync, readSync, realpathSync, rmdirSync, unlinkSync, writeSync,
  type BigIntStats,
} from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

import { z } from 'zod'

import { sqlite } from '@/db/client'

export type BashOutputStream = 'stdout' | 'stderr'
type StreamReceipts = Record<BashOutputStream, { bytes: number; sha256: string; complete: boolean }>
export type BashOutputArchiveReceipt = {
  status: 'complete' | 'partial'; archiveId: string; expiresAt: number; streams: StreamReceipts; reasons?: string[]
} | {
  status: 'unavailable'; archiveId?: never; expiresAt?: never; streams?: StreamReceipts; reasons: string[]
}

const MAX_BYTES = 8 * 1024 * 1024
const STDERR_RESERVED_BYTES = 512 * 1024
const MAX_ARCHIVES = 16
const MAX_STORAGE_BYTES = 1024 * 1024 * 1024
const SWEEP_INTERVAL_MS = 60 * 60 * 1000
const TTL_MS = 24 * 60 * 60 * 1000
const PIPES: BashOutputStream[] = ['stdout', 'stderr']
const FIXED_FILES = new Set(['reservation.json', 'stdout.bin', 'stderr.bin', 'metadata.json'])
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const archiveIdSchema = z.string().regex(/^bao_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
const identitySchema = z.object({ dev: z.string(), ino: z.string(), birthtimeNs: z.string(),
  mtimeNs: z.string(), ctimeNs: z.string() }).strict()
const reservationSchema = z.object({ version: z.literal(1), conversationId: idSchema, archiveId: archiveIdSchema,
  createdAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative() }).strict()
const pipeSchema = z.object({ bytes: z.number().int().min(0).max(MAX_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u), complete: z.boolean(), identity: identitySchema }).strict()
const metadataSchema = reservationSchema.extend({ status: z.enum(['complete', 'partial']),
  streams: z.object({ stdout: pipeSchema, stderr: pipeSchema }).strict(),
  reasons: z.array(z.string().max(80)).max(10).optional() }).strict()
type Reservation = z.infer<typeof reservationSchema>
type Identity = z.infer<typeof identitySchema>
type OwnedDirectory = { path: string; identity: Identity }
type Store = { parents: OwnedDirectory[]; directory: string; conversationId: string }
type ActiveArchive = { expiresAt: number; discard(): void }
const archiveGlobal = globalThis as typeof globalThis & {
  __agenthubBashOutputWriters?: Map<string, ActiveArchive>
  __agenthubBashOutputSweepTimer?: ReturnType<typeof setInterval>
}
const active = archiveGlobal.__agenthubBashOutputWriters ??= new Map<string, ActiveArchive>()

export class BashOutputArchiveQuotaError extends Error {}

function identity(stat: BigIntStats): Identity {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) }
}

function sameNode(stat: BigIntStats, expected: Identity): boolean {
  return String(stat.dev) === expected.dev && String(stat.ino) === expected.ino
    && String(stat.birthtimeNs) === expected.birthtimeNs
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.isFile() && right.isFile() && left.nlink === BigInt(1) && right.nlink === BigInt(1)
    && sameNode(left, identity(right)) && left.size === right.size
    && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

function rememberDirectory(filename: string): OwnedDirectory {
  const stat = lstatSync(filename, { bigint: true })
  if (!stat.isDirectory()) throw new Error('Unsafe Bash archive directory')
  return { path: filename, identity: identity(stat) }
}

function verifyParents(parents: readonly OwnedDirectory[]): void {
  for (const entry of parents) {
    const stat = lstatSync(entry.path, { bigint: true })
    if (!stat.isDirectory() || !sameNode(stat, entry.identity)) throw new Error('Bash archive directory changed')
  }
}

function archiveDirectoryUnder(parents: OwnedDirectory[], segment: string, create: boolean): OwnedDirectory {
  verifyParents(parents)
  const filename = path.join(parents[parents.length - 1].path, segment)
  if (create) {
    try { mkdirSync(filename, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  return rememberDirectory(filename)
}

function archiveRoot(create: boolean): OwnedDirectory[] {
  const configured = path.resolve(process.env.AGENTHUB_DATA_DIR ?? path.resolve(process.cwd(), '.agenthub-data'))
  if (create) mkdirSync(configured, { recursive: true, mode: 0o700 })
  const configuredDirectory = rememberDirectory(configured)
  const root = realpathSync(configured)
  const rootDirectory = rememberDirectory(root)
  if (!sameNode(lstatSync(root, { bigint: true }), configuredDirectory.identity)) {
    throw new Error('Bash archive data directory changed')
  }
  const parents = configured === root ? [rootDirectory] : [configuredDirectory, rootDirectory]
  return [...parents, archiveDirectoryUnder(parents, 'bash-output-archives', create)]
}

function conversationStore(root: OwnedDirectory[], conversationId: string, create: boolean): Store {
  idSchema.parse(conversationId)
  const directory = archiveDirectoryUnder(root, conversationId, create)
  const parents = [...root, directory]
  verifyParents(parents)
  return { parents, directory: directory.path, conversationId }
}

function readMetadata(filename: string, parents: readonly OwnedDirectory[]): { value: unknown; stat: BigIntStats } {
  verifyParents(parents)
  const before = lstatSync(filename, { bigint: true })
  if (!before.isFile() || before.nlink !== BigInt(1) || before.size > BigInt(8192)) throw new Error('Unsafe Bash archive metadata')
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!sameFile(before, fstatSync(fd, { bigint: true }))) throw new Error('Bash archive metadata changed')
    const content = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < content.length) {
      const count = readSync(fd, content, offset, content.length - offset, offset)
      if (count <= 0) throw new Error('Bash archive metadata ended early')
      offset += count
    }
    verifyParents(parents)
    if (!sameFile(before, fstatSync(fd, { bigint: true }))
      || !sameFile(before, lstatSync(filename, { bigint: true }))) throw new Error('Bash archive metadata changed')
    return { value: JSON.parse(content.toString('utf8')) as unknown, stat: before }
  } finally { closeSync(fd) }
}

function writeAll(fd: number, chunk: Buffer): void {
  let offset = 0
  while (offset < chunk.length) {
    const count = writeSync(fd, chunk, offset, chunk.length - offset)
    if (count <= 0) throw new Error('Bash archive write did not advance')
    offset += count
  }
}

function writeMetadata(filename: string, content: unknown, parents: readonly OwnedDirectory[]): void {
  verifyParents(parents)
  const fd = openSync(filename, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    writeAll(fd, Buffer.from(JSON.stringify(content)))
    fsyncSync(fd)
    verifyParents(parents)
  } finally { closeSync(fd) }
}

function removeArchive(store: Store, directory: OwnedDirectory): void {
  const parents = [...store.parents, directory]
  verifyParents(parents)
  const names = readdirSync(directory.path)
  if (names.some(name => !FIXED_FILES.has(name))) return
  const entries = names.map(name => ({ filename: path.join(directory.path, name),
    stat: lstatSync(path.join(directory.path, name), { bigint: true }) }))
  if (entries.some(entry => !entry.stat.isFile() || entry.stat.nlink !== BigInt(1))) return
  for (const entry of entries) {
    verifyParents(parents)
    if (!sameFile(entry.stat, lstatSync(entry.filename, { bigint: true }))) return
    unlinkSync(entry.filename)
  }
  verifyParents(parents)
  rmdirSync(directory.path)
}

function reclaimExpired(store: Store): number {
  verifyParents(store.parents)
  const directories: { directory: OwnedDirectory; expiresAt: number; running?: ActiveArchive }[] = []
  for (const name of readdirSync(store.directory)) {
    if (!archiveIdSchema.safeParse(name).success) continue
    try {
      const directory = rememberDirectory(path.join(store.directory, name))
      let expiresAt = Number(lstatSync(directory.path, { bigint: true }).mtimeMs) + TTL_MS
      try {
        const reservation = reservationSchema.parse(readMetadata(path.join(directory.path, 'reservation.json'), [...store.parents, directory]).value)
        if (reservation.archiveId === name && reservation.conversationId === store.conversationId
          && reservation.expiresAt === reservation.createdAt + TTL_MS) expiresAt = reservation.expiresAt
      } catch { /* A crashed reservation can expire from its original directory timestamp. */ }
      directories.push({ directory, expiresAt, running: active.get(directory.path) })
    } catch { /* Unsafe entries count toward quota but are not followed or deleted. */ }
  }
  for (const entry of directories.sort((left, right) => Number(!!left.running) - Number(!!right.running))) {
    if (Math.max(entry.expiresAt, entry.running?.expiresAt ?? 0) > Date.now()) continue
    entry.running?.discard()
    try { removeArchive(store, entry.directory) } catch { /* A replaced directory is never followed for cleanup. */ }
  }
  verifyParents(store.parents)
  return readdirSync(store.directory).length
}

function* listArchiveStores(root: OwnedDirectory[]): Generator<Store> {
  verifyParents(root)
  for (const entry of readdirSync(root[root.length - 1].path, { withFileTypes: true })) {
    if (!entry.isDirectory() || !idSchema.safeParse(entry.name).success) continue
    try {
      yield conversationStore(root, entry.name, false)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  verifyParents(root)
}

function reclaimAllExpired(root: OwnedDirectory[]): void {
  for (const store of listArchiveStores(root)) {
    try { reclaimExpired(store) } catch { /* Continue with other owned conversations. */ }
  }
}

export function sweepExpiredBashOutputArchives(): void {
  try {
    const root = archiveRoot(false)
    sqlite.transaction(() => reclaimAllExpired(root)).immediate()
  } catch { /* A missing or inaccessible archive store must not prevent server startup. */ }
}

export function startBashOutputArchiveMaintenance(): void {
  if (archiveGlobal.__agenthubBashOutputSweepTimer) return
  sweepExpiredBashOutputArchives()
  archiveGlobal.__agenthubBashOutputSweepTimer = setInterval(
    sweepExpiredBashOutputArchives, SWEEP_INTERVAL_MS,
  ).unref()
}

function archivedOrReservedBytes(store: Store, archiveId: string): number {
  let observedBytes = 0
  try {
    verifyParents(store.parents)
    const directory = rememberDirectory(path.join(store.directory, archiveId))
    const parents = [...store.parents, directory]
    const stats = PIPES.map(stream => {
      const stat = lstatSync(path.join(directory.path, `${stream}.bin`), { bigint: true })
      if (stat.isFile()) observedBytes += Number(stat.size)
      return stat
    })
    if (observedBytes > MAX_BYTES) return observedBytes
    const metadata = metadataSchema.parse(readMetadata(path.join(directory.path, 'metadata.json'), parents).value)
    // A reservation can still grow until both files are closed and sealed.
    const sealed = metadata.conversationId === store.conversationId && metadata.archiveId === archiveId
      && PIPES.every((stream, index) => {
        const stat = stats[index]
        const recorded = metadata.streams[stream]
        return stat.isFile() && stat.nlink === BigInt(1) && stat.size === BigInt(recorded.bytes)
          && sameNode(stat, recorded.identity) && String(stat.mtimeNs) === recorded.identity.mtimeNs
          && String(stat.ctimeNs) === recorded.identity.ctimeNs
      })
    return sealed ? observedBytes : MAX_BYTES
  } catch {
    return Math.max(MAX_BYTES, observedBytes)
  }
}

function hasArchiveCapacity(root: OwnedDirectory[]): boolean {
  let usedBytes = 0
  for (const store of listArchiveStores(root)) {
    verifyParents(store.parents)
    for (const archiveId of readdirSync(store.directory)) {
      if (!archiveIdSchema.safeParse(archiveId).success) continue
      usedBytes += archivedOrReservedBytes(store, archiveId)
      if (usedBytes + MAX_BYTES > MAX_STORAGE_BYTES) return false
    }
  }
  return true
}

function bookArchive(conversationId: string) {
  const root = archiveRoot(true)
  const store = conversationStore(root, conversationId, true)
  if (reclaimExpired(store) >= MAX_ARCHIVES) return null
  if (!hasArchiveCapacity(root)) {
    reclaimAllExpired(root)
    if (!hasArchiveCapacity(root)) throw new BashOutputArchiveQuotaError('Bash archive storage quota exhausted')
  }
  verifyParents(store.parents)
  const archiveId = `bao_${randomUUID()}`
  const filename = path.join(store.directory, archiveId)
  mkdirSync(filename, { mode: 0o700 })
  const directory = rememberDirectory(filename)
  return { store, archiveId, directory }
}

interface PipeCapture {
  fd?: number
  node: Identity
  bytes: number
  hash: Hash
  omitted: boolean
  failed: boolean
}

export function createBashOutputArchive(conversationId: string): {
  write(stream: BashOutputStream, chunk: Buffer): void
  finish(ended: Record<BashOutputStream, boolean>, interrupted: boolean): BashOutputArchiveReceipt
  discard(): void
} | null {
  const booking = sqlite.transaction(bookArchive).immediate(conversationId)
  if (!booking) return null
  const { store, archiveId, directory } = booking
  const filename = directory.path
  const parents = [...store.parents, directory]
  const createdAt = Date.now()
  const reservation: Reservation = { version: 1, archiveId, conversationId, createdAt, expiresAt: createdAt + TTL_MS }
  const streams = {} as Record<BashOutputStream, PipeCapture>
  const reasons = new Set<string>()
  let final: BashOutputArchiveReceipt | undefined
  const closeFiles = () => {
    for (const stream of PIPES) {
      const capture = streams[stream]
      if (capture?.fd === undefined) continue
      const fd = capture.fd
      capture.fd = undefined
      try { closeSync(fd) } catch { reasons.add('storage_close_failed') }
    }
  }
  const receiptStreams = (ended: Record<BashOutputStream, boolean>, interrupted: boolean) =>
    Object.fromEntries(PIPES.map(stream => [stream, {
      bytes: streams[stream]?.bytes ?? 0,
      sha256: streams[stream]?.hash.copy().digest('hex') ?? createHash('sha256').digest('hex'),
      complete: !interrupted && ended[stream] && !streams[stream]?.omitted && !streams[stream]?.failed,
    }])) as StreamReceipts
  const unavailable = (reason: string): BashOutputArchiveReceipt => ({ status: 'unavailable',
    streams: receiptStreams({ stdout: false, stderr: false }, true), reasons: [...new Set([...reasons, reason])] })
  const discard = () => {
    if (final?.archiveId) return
    closeFiles()
    active.delete(directory.path)
    final ??= unavailable('discarded')
    try { removeArchive(store, directory) } catch { /* Cleanup owns only the original directory and fixed regular files. */ }
  }
  try {
    writeMetadata(path.join(filename, 'reservation.json'), reservation, parents)
    for (const stream of PIPES) {
      verifyParents(parents)
      const fd = openSync(path.join(filename, `${stream}.bin`),
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      streams[stream] = { fd, node: identity(fstatSync(fd, { bigint: true })), bytes: 0,
        hash: createHash('sha256'), omitted: false, failed: false }
    }
    active.set(directory.path, { expiresAt: reservation.expiresAt, discard })
  } catch (error) {
    discard()
    throw error
  }
  return {
    discard,
    write(stream, chunk) {
      let capture: PipeCapture | undefined
      try {
        if (final || !PIPES.includes(stream) || !Buffer.isBuffer(chunk)) return
        if (Date.now() >= reservation.expiresAt) {
          discard()
          return
        }
        capture = streams[stream]
        if (!capture) return
        if (capture.failed || capture.fd === undefined) { if (chunk.length > 0) capture.omitted = true; return }
        verifyParents(parents)
        const stat = fstatSync(capture.fd, { bigint: true })
        if (!stat.isFile() || stat.nlink !== BigInt(1) || !sameNode(stat, capture.node)
          || stat.size !== BigInt(capture.bytes)
          || !sameFile(stat, lstatSync(path.join(filename, `${stream}.bin`), { bigint: true }))) {
          throw new Error('Bash archive stream changed')
        }
        const stderrBytes = stream === 'stdout'
          ? Math.max(streams.stderr.bytes, STDERR_RESERVED_BYTES)
          : streams.stderr.bytes
        const length = Math.min(chunk.length, MAX_BYTES - streams.stdout.bytes - stderrBytes)
        let offset = 0
        while (offset < length) {
          const count = writeSync(capture.fd, chunk, offset, length - offset)
          if (count <= 0) throw new Error('Bash archive write did not advance')
          capture.hash.update(chunk.subarray(offset, offset + count))
          capture.bytes += count
          offset += count
        }
        if (length < chunk.length) { capture.omitted = true; reasons.add('size_limit') }
      } catch {
        if (capture) { capture.failed = true; capture.omitted = true }
        reasons.add(PIPES.includes(stream) ? `${stream}_storage_write_failed` : 'storage_write_failed')
      }
    },
    finish(ended, interrupted) {
      if (final) return final
      try {
        verifyParents(parents)
        if (Date.now() >= reservation.expiresAt) throw new Error('Bash archive expired during capture')
        const receipt = receiptStreams(ended, interrupted)
        const files = {} as Record<BashOutputStream, z.infer<typeof pipeSchema>>
        for (const stream of PIPES) {
          const capture = streams[stream]
          if (capture.fd === undefined) throw new Error('Bash archive stream is closed')
          fsyncSync(capture.fd)
          const stat = fstatSync(capture.fd, { bigint: true })
          if (!stat.isFile() || stat.nlink !== BigInt(1) || !sameNode(stat, capture.node)
            || stat.size !== BigInt(capture.bytes)) throw new Error('Bash archive stream changed before sealing')
          const digest = createHash('sha256')
          const buffer = Buffer.alloc(64 * 1024)
          let offset = 0
          while (offset < capture.bytes) {
            const count = readSync(capture.fd, buffer, 0, Math.min(buffer.length, capture.bytes - offset), offset)
            if (count <= 0) throw new Error('Bash archive stream ended before sealing')
            digest.update(buffer.subarray(0, count))
            offset += count
          }
          if (digest.digest('hex') !== receipt[stream].sha256
            || !sameFile(stat, fstatSync(capture.fd, { bigint: true }))
            || !sameFile(stat, lstatSync(path.join(filename, `${stream}.bin`), { bigint: true }))) {
            throw new Error('Bash archive stream changed while sealing')
          }
          files[stream] = { ...receipt[stream], identity: identity(stat) }
          if (!ended[stream]) reasons.add(`${stream}_eof_not_observed`)
        }
        if (interrupted) reasons.add('interrupted')
        closeFiles()
        if (reasons.has('storage_close_failed')) throw new Error('Bash archive close failed')
        const status = receipt.stdout.complete && receipt.stderr.complete ? 'complete' : 'partial'
        const metadata = { ...reservation, status, streams: files, ...(reasons.size > 0 ? { reasons: [...reasons] } : {}) }
        writeMetadata(path.join(filename, 'metadata.json'), metadataSchema.parse(metadata), parents)
        final = { status, archiveId, expiresAt: reservation.expiresAt, streams: receipt,
          ...(reasons.size > 0 ? { reasons: [...reasons] } : {}) }
        active.delete(directory.path)
      } catch {
        final = unavailable('storage_finalize_failed')
        discard()
      }
      return final
    },
  }
}

export async function openBashOutputArchive(
  conversationId: string, archiveId: string, stream: BashOutputStream,
): Promise<{ handle: FileHandle; bytes: number; sha256: string; complete: boolean; expiresAt: number;
  assertUnchanged(): Promise<void> } | null> {
  let handle: FileHandle | undefined
  try {
    archiveIdSchema.parse(archiveId)
    if (!PIPES.includes(stream)) return null
    const store = conversationStore(archiveRoot(false), conversationId, false)
    const directory = rememberDirectory(path.join(store.directory, archiveId))
    const parents = [...store.parents, directory]
    const metadataPath = path.join(directory.path, 'metadata.json')
    const metadataEntry = readMetadata(metadataPath, parents)
    const metadata = metadataSchema.parse(metadataEntry.value)
    if (metadata.conversationId !== conversationId || metadata.archiveId !== archiveId
      || metadata.expiresAt !== metadata.createdAt + TTL_MS || metadata.expiresAt <= Date.now()
      || metadata.streams.stdout.bytes + metadata.streams.stderr.bytes > MAX_BYTES) return null
    const selected = metadata.streams[stream]
    const filename = path.join(directory.path, `${stream}.bin`)
    const before = lstatSync(filename, { bigint: true })
    if (!before.isFile() || before.nlink !== BigInt(1) || !sameNode(before, selected.identity)
      || before.size !== BigInt(selected.bytes) || before.mtimeNs.toString() !== selected.identity.mtimeNs
      || before.ctimeNs.toString() !== selected.identity.ctimeNs) return null
    handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const checkedHandle = handle
    const assertUnchanged = async () => {
      verifyParents(parents)
      const descriptor = await checkedHandle.stat({ bigint: true })
      verifyParents(parents)
      if (!sameFile(before, descriptor) || !sameFile(before, lstatSync(filename, { bigint: true }))
        || !sameFile(metadataEntry.stat, lstatSync(metadataPath, { bigint: true })) || metadata.expiresAt <= Date.now()) {
        throw new Error('Bash archive stream changed or expired')
      }
    }
    await assertUnchanged()
    return { handle, bytes: selected.bytes, sha256: selected.sha256, complete: selected.complete,
      expiresAt: metadata.expiresAt, assertUnchanged }
  } catch {
    if (handle) await handle.close().catch(() => {})
    return null
  }
}

export function deleteBashOutputArchives(conversationId: string): void {
  try {
    const store = conversationStore(archiveRoot(false), conversationId, false)
    for (const entry of readdirSync(store.directory)) {
      if (!archiveIdSchema.safeParse(entry).success) continue
      const filename = path.join(store.directory, entry)
      active.get(filename)?.discard()
      try { removeArchive(store, rememberDirectory(filename)) } catch { /* Unsafe or replaced entries are preserved. */ }
    }
    verifyParents(store.parents)
    rmdirSync(store.directory)
  } catch { /* Conversation deletion remains best effort. */ }
}
