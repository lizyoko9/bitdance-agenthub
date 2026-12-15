import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'

import type { WorkspaceRow } from '@/db/schema'
import type { FileDeliveryCheck } from '@/shared/file-delivery-check'
import type { IsolatedChangeSummary, IsolatedChangesetSummary, IsolatedChangesetView } from '@/shared/isolated-workspace'

import { MAX_DELIVERY_FILE_BYTES, MAX_DELIVERY_SNAPSHOT_BYTES, type DeliverySnapshot } from './delivery-validation-engine'
import { evaluateFileDeliverySnapshots, type FileDeliveryBaselineFile } from './file-delivery-check'
import type { FileDeliveryPlan } from './file-delivery-plan'
import {
  assertIsolatedDirectory, canonicalIsolatedRoot, digestBytes, isolatedDataDir, isExcludedIsolatedPath,
  isIsolatedMissing, ISOLATED_MAX_WORKSPACE_BYTES, ISOLATED_MAX_WORKSPACE_ENTRIES, normalizeIsolatedPath,
  readIsolatedRegularFile, type DirectoryIdentity, type FileIdentity, type IsolatedSource,
} from './isolated-source'
import type { IsolatedFile, IsolatedSnapshot } from './isolated-workspace-types'

export { captureIsolatedSource, type IsolatedSource } from './isolated-source'

const MAX_DIFF_FILE_BYTES = 1_048_576

interface ManifestChange extends IsolatedChangeSummary {
  before: FileIdentity | null
  afterMode: number | null
  previewOld: boolean
  previewNew: boolean
}

interface Manifest {
  version: 1
  conversationId: string
  runId: string
  root: string
  workspaceId: string
  directories: Record<string, DirectoryIdentity>
  changes: ManifestChange[]
}

interface Journal {
  status: IsolatedChangesetSummary['status'] | 'applying'
  currentPath?: string
  currentTemporary?: string
  appliedPaths: string[]
  error?: string
}

interface StoredChangeset {
  directory: string
  manifest: Manifest
  digest: string
}

const moduleGlobal = globalThis as typeof globalThis & { agentHubIsolatedSourceLocks?: Map<string, Promise<void>> }
const locks = moduleGlobal.agentHubIsolatedSourceLocks ??= new Map()

export async function withSourceLock<T>(root: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(root) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  locks.set(root, current)
  await previous
  try {
    return await work()
  } finally {
    if (locks.get(root) === current) locks.delete(root)
    release()
  }
}

function validateId(id: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw new Error('Invalid isolated changeset identity')
  return id
}

function conversationDirectory(conversationId: string): string {
  return path.join(isolatedDataDir(), 'isolated-changesets', validateId(conversationId))
}

function manifestDigest(manifest: Manifest): string {
  return digestBytes(Buffer.from(JSON.stringify(manifest)))
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function writeFreshFile(filename: string, bytes: Buffer, mode: number): Promise<void> {
  const handle = await open(filename, 'wx', mode)
  try {
    await handle.writeFile(bytes)
    // A restrictive process umask may have changed the mode at creation.
    await handle.chmod(mode)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function writeJournal(directory: string, digest: string, journal: Journal): Promise<void> {
  const temp = path.join(directory, `.journal-${randomUUID()}`)
  try {
    await writeFreshFile(temp, Buffer.from(JSON.stringify({ ...journal, digest })), 0o600)
    await rename(temp, path.join(directory, 'journal.json'))
    await syncDirectory(directory)
  } finally {
    await rm(temp, { force: true })
  }
}

function utf8(bytes: Buffer): string | null {
  if (bytes.length > MAX_DIFF_FILE_BYTES || bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

function isolatedPathKey(relative: string): string {
  return relative.normalize('NFC').toLowerCase()
}

function checkedFinalSnapshot(snapshot: IsolatedSnapshot, includeUnsupportedPathAliases = false) {
  const files = new Map<string, IsolatedFile>()
  const unavailable = new Map((snapshot.unsupported ?? []).map(relative => [relative, 'Worker could not seal a regular file at this path']))
  const prefixes = new Map<string, string>()
  const directories = new Set<string>()
  const ambiguousPrefixes = new Set<string>()
  if (snapshot.files.length + unavailable.size > ISOLATED_MAX_WORKSPACE_ENTRIES) {
    throw new Error('Sealed snapshot exceeds isolated workspace entry limit')
  }

  function indexPath(parts: readonly string[], filePath: string) {
    let relative = ''
    for (const [index, part] of parts.entries()) {
      relative = relative ? `${relative}/${part}` : part
      const key = isolatedPathKey(relative)
      const known = prefixes.get(key)
      if (known !== undefined && known !== relative) {
        unavailable.set(filePath, 'Snapshot contains case or Unicode path aliases')
        ambiguousPrefixes.add(key)
      }
      prefixes.set(key, relative)
      if (index < parts.length - 1) {
        if (files.has(relative)) {
          unavailable.set(filePath, 'Snapshot file and directory paths overlap')
          ambiguousPrefixes.add(key)
        }
        directories.add(relative)
      }
    }
  }
  if (includeUnsupportedPathAliases) {
    for (const relative of unavailable.keys()) {
      let parts: string[]
      try { parts = normalizeIsolatedPath(relative) } catch { continue }
      indexPath(parts, relative)
    }
  }

  let bytes = 0
  for (const file of snapshot.files) {
    if (!Buffer.isBuffer(file.bytes) || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o7777) {
      throw new Error('Sealed snapshot has invalid file metadata')
    }
    bytes += file.bytes.length
    if (bytes > ISOLATED_MAX_WORKSPACE_BYTES) throw new Error('Sealed snapshot exceeds isolated workspace byte limit')
    let parts: string[]
    try {
      parts = normalizeIsolatedPath(file.path)
    } catch {
      unavailable.set(file.path, 'Snapshot path is not an eligible relative file path')
      continue
    }
    if (isExcludedIsolatedPath(file.path)) unavailable.set(file.path, 'Path is excluded from isolated projects')
    if (files.has(file.path) || directories.has(file.path)) unavailable.set(file.path, 'Snapshot contains a duplicate or aliased path')
    indexPath(parts, file.path)
    files.set(file.path, file)
  }
  return { files, unavailable, ambiguousPrefixes }
}

export function hasCompleteIsolatedInventory(snapshot: IsolatedSnapshot): boolean {
  return checkedFinalSnapshot(snapshot, true).unavailable.size === 0
}

export function checkIsolatedFileDelivery(
  source: IsolatedSource,
  snapshot: IsolatedSnapshot,
  plan: FileDeliveryPlan,
  signal: AbortSignal,
): FileDeliveryCheck[] {
  signal.throwIfAborted()
  const { files, unavailable, ambiguousPrefixes } = checkedFinalSnapshot(snapshot, true)
  const blockedPaths = new Set([...ambiguousPrefixes, ...Array.from(unavailable.keys(), isolatedPathKey)])
  const observations = new Map<string, DeliverySnapshot>()
  const baseline = new Map<string, FileDeliveryBaselineFile>()
  const writes = new Map<string, string>()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = MAX_DELIVERY_SNAPSHOT_BYTES

  for (const { path: relative } of plan.targets) {
    signal.throwIfAborted()
    let eligible = false
    try {
      const parts = normalizeIsolatedPath(relative)
      eligible = !isExcludedIsolatedPath(relative) && !parts.some((_, index) =>
        blockedPaths.has(isolatedPathKey(parts.slice(0, index + 1).join('/'))))
    } catch {
      // A declared path can meet delivery rules but exceed the worker's narrower path bounds.
    }
    if (!eligible) {
      observations.set(relative, { status: 'unavailable', reason: '封存副本中该路径或其父目录不可安全核查。' })
      continue
    }
    const file = files.get(relative)
    if (!file) {
      observations.set(relative, { status: 'missing', reason: '封存副本中没有该文件。' })
      continue
    }
    if (file.bytes.length > MAX_DELIVERY_FILE_BYTES || file.bytes.length > remaining) {
      observations.set(relative, { status: 'unavailable', reason: '封存文件超过交付检查的读取上限。' })
      continue
    }
    let text: string | undefined
    if (!file.bytes.includes(0)) {
      try { text = decoder.decode(file.bytes) } catch { /* Invalid UTF-8 has no checkable text. */ }
    }
    if (text === undefined) {
      observations.set(relative, { status: 'unavailable', reason: '封存文件不是完整的 UTF-8 文本。' })
      continue
    }
    const sha256 = digestBytes(file.bytes)
    observations.set(relative, { status: 'ready', text, sha256 })
    remaining -= file.bytes.length
    if (plan.intent !== 'verify') {
      const old = Object.hasOwn(source.identities, relative) ? source.identities[relative] : undefined
      baseline.set(relative, old ? { status: 'ready', sha256: old.sha256 } : { status: 'missing' })
      if (sha256 !== old?.sha256) writes.set(relative, sha256)
    }
  }
  return evaluateFileDeliverySnapshots(plan, observations, baseline, writes)
}

function makeChanges(source: IsolatedSource, snapshot: IsolatedSnapshot) {
  const oldFiles = new Map(source.files.map(file => [file.path, file]))
  const { files: newFiles, unavailable } = checkedFinalSnapshot(snapshot)
  const changes: ManifestChange[] = []
  const changesBytes: { old?: Buffer; next?: Buffer }[] = []
  const paths = new Set([...oldFiles.keys(), ...newFiles.keys(), ...unavailable.keys()])
  for (const relative of [...paths].sort()) {
    const old = oldFiles.get(relative)
    const next = newFiles.get(relative)
    const before = Object.hasOwn(source.identities, relative) ? source.identities[relative] : null
    const oldSha256 = before?.sha256 ?? null
    const newSha256 = next ? digestBytes(next.bytes) : null
    let reason = unavailable.get(relative)
    if (!reason && old && next && old.mode === next.mode && oldSha256 === newSha256) continue

    const previewOld = old !== undefined && utf8(old.bytes) !== null
    const previewNew = next !== undefined && utf8(next.bytes) !== null
    if (!reason && !next) reason = 'File deletion is not applicable in this workspace mode'
    if (!reason && next && (next.mode !== (old?.mode ?? 0o644) || (next.mode & 0o7000) !== 0)) {
      reason = 'File mode changes and unexpected new-file modes are not applicable'
    }
    if (!reason && ((old && !previewOld) || !previewNew)) {
      reason = 'The exact text preview is unavailable for binary or oversized files'
    }

    changes.push({
      path: relative, kind: unavailable.has(relative) ? 'unsupported' : !next ? 'deleted' :
        reason ? 'unsupported' : old ? 'modified' : 'added',
      before, afterMode: next?.mode ?? null, oldSha256, newSha256,
      sizeBytes: next?.bytes.length ?? 0, previewOld, previewNew, ...(reason ? { reason } : {}),
    })
    changesBytes.push({ old: previewOld ? old?.bytes : undefined, next: previewNew ? next?.bytes : undefined })
  }
  return { changes, changesBytes }
}

export async function recordIsolatedChangeset(args: {
  conversationId: string
  runId: string
  source: IsolatedSource
  snapshot: IsolatedSnapshot
  /** Check the final delta, including an empty one, before it can become an applicable review. */
  checkChanges?: (changes: readonly IsolatedChangeSummary[]) => void
}): Promise<IsolatedChangesetView | null> {
  const { conversationId, runId, source } = args
  if (conversationId !== source.conversationId) throw new Error('Isolated source belongs to a different conversation')
  const parent = conversationDirectory(conversationId)
  const directory = path.join(parent, validateId(runId))
  const { changes, changesBytes } = makeChanges(source, args.snapshot)
  if (!changes.some(change => change.reason !== undefined)) args.checkChanges?.(changes)
  if (changes.length === 0) return null
  const manifest: Manifest = {
    version: 1, conversationId, runId, root: source.root, workspaceId: source.workspaceId,
    directories: source.directories, changes,
  }
  const digest = manifestDigest(manifest)
  const journal: Journal = {
    status: changes.some(change => change.reason !== undefined) ? 'unsupported' : 'pending',
    appliedPaths: [],
  }
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(path.join(parent, '.building-'))
  try {
    for (const [index, bytes] of changesBytes.entries()) {
      if (bytes.old) await writeFreshFile(path.join(staging, `${index}-old`), bytes.old, 0o600)
      if (bytes.next) await writeFreshFile(path.join(staging, `${index}-new`), bytes.next, 0o600)
    }
    await writeFreshFile(path.join(staging, 'manifest.json'), Buffer.from(JSON.stringify({ manifest, digest })), 0o600)
    await writeJournal(staging, digest, journal)
    await rename(staging, directory)
    await syncDirectory(parent)
    await syncDirectory(path.dirname(parent))
    await syncDirectory(isolatedDataDir())
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return buildView({ directory, manifest, digest }, journal)
}

async function readStored(conversationId: string, runId: string): Promise<StoredChangeset | null> {
  const directory = path.join(conversationDirectory(conversationId), validateId(runId))
  let data: Buffer
  try {
    data = await readFile(path.join(directory, 'manifest.json'))
  } catch (error) {
    if (isIsolatedMissing(error)) return null
    throw error
  }
  const { manifest, digest } = JSON.parse(data.toString('utf8')) as { manifest: Manifest; digest: string }
  if (manifest.version !== 1 || manifest.conversationId !== conversationId || manifest.runId !== runId ||
      manifestDigest(manifest) !== digest) {
    throw new Error('Stored isolated review identity or digest did not match')
  }
  return { directory, manifest, digest }
}

async function readJournal(stored: StoredChangeset): Promise<Journal> {
  const journal = JSON.parse(await readFile(path.join(stored.directory, 'journal.json'), 'utf8')) as Journal & { digest: string }
  const paths = stored.manifest.changes.map(change => change.path)
  if (journal.digest !== stored.digest || !Array.isArray(journal.appliedPaths) ||
      journal.appliedPaths.some((file, index) => file !== paths[index]) ||
      (journal.status === 'applied' && journal.appliedPaths.length !== paths.length)) {
    throw new Error('Stored apply journal did not match its immutable review')
  }
  if (journal.status === 'applying') {
    const error = journal.currentPath
      ? `Application was interrupted at ${journal.currentPath}. Verify the original project before trying again.`
      : 'Application was interrupted. Verify the original project before trying again.'
    return { ...journal, status: 'recovery_required', error }
  }
  return journal
}

function summarize(stored: StoredChangeset, journal: Journal): IsolatedChangesetSummary {
  const { conversationId, runId, changes } = stored.manifest
  const status = journal.status === 'applying' ? 'recovery_required' : journal.status
  return {
    conversationId, runId, digest: stored.digest, status,
    changes: changes.map(({ path, kind, oldSha256, newSha256, sizeBytes, reason }) =>
      ({ path, kind, oldSha256, newSha256, sizeBytes, ...(reason ? { reason } : {}) })),
    ...(journal.error ? { error: journal.error } : {}),
  }
}

async function checkedBlob(stored: StoredChangeset, index: number, kind: 'old' | 'new', hash: string | null): Promise<Buffer> {
  const bytes = await readFile(path.join(stored.directory, `${index}-${kind}`))
  if (bytes.length > MAX_DIFF_FILE_BYTES || digestBytes(bytes) !== hash || utf8(bytes) === null) {
    throw new Error('Frozen review file did not match its manifest')
  }
  return bytes
}

async function buildView(stored: StoredChangeset, journal: Journal, filePath?: string): Promise<IsolatedChangesetView> {
  const summary = summarize(stored, journal)
  const changes = await Promise.all(summary.changes.map(async (change, index) => {
    const source = stored.manifest.changes[index]
    const selected = filePath === change.path
    const oldText = selected && source.previewOld ? utf8(await checkedBlob(stored, index, 'old', source.oldSha256)) : null
    const newText = selected && source.previewNew ? utf8(await checkedBlob(stored, index, 'new', source.newSha256)) : null
    return { ...change, oldText, newText }
  }))
  return { ...summary, changes }
}

export async function getIsolatedChangeset(conversationId: string, runId: string, filePath?: string): Promise<IsolatedChangesetView | null> {
  const stored = await readStored(conversationId, runId)
  if (!stored) return null
  return withSourceLock(stored.manifest.root, async () => buildView(stored, await readJournal(stored), filePath))
}

export async function listIsolatedChangesets(conversationId: string): Promise<IsolatedChangesetSummary[]> {
  const parent = conversationDirectory(conversationId)
  let ids: string[]
  try {
    ids = await readdir(parent)
  } catch (error) {
    if (isIsolatedMissing(error)) return []
    throw error
  }
  const reviews: IsolatedChangesetSummary[] = []
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) continue
    const stored = await readStored(conversationId, id)
    if (stored) reviews.push(await withSourceLock(stored.manifest.root, async () => summarize(stored, await readJournal(stored))))
  }
  return reviews
}

interface Decision {
  conversationId: string
  runId: string
  digest: string
  decision: 'apply' | 'reject'
  workspace: WorkspaceRow
  authorize?: () => boolean
}

function assertAuthorized(args: Decision): void {
  if (args.authorize && !args.authorize()) throw new Error('The isolated task no longer authorizes this review')
}

interface ApplyContext {
  args: Decision
  manifest: Manifest
  createdDirectories: Map<string, DirectoryIdentity>
  mutated: boolean
}

async function verifyRoot(ctx: ApplyContext): Promise<void> {
  assertAuthorized(ctx.args)
  const { workspace } = ctx.args
  const { workspaceId, conversationId, root, directories } = ctx.manifest
  if (workspace.id !== workspaceId || workspace.conversationId !== conversationId ||
      await canonicalIsolatedRoot(workspace) !== root) {
    throw new Error('The bound source workspace has changed')
  }
  await assertIsolatedDirectory(root, directories[''])
}

function sameFileIdentity(actual: FileIdentity, expected: FileIdentity): boolean {
  return actual.sha256 === expected.sha256 && actual.size === expected.size && actual.dev === expected.dev &&
    actual.ino === expected.ino && actual.mode === expected.mode && actual.mtimeNs === expected.mtimeNs &&
    actual.ctimeNs === expected.ctimeNs
}

async function assertAbsent(filename: string): Promise<void> {
  try {
    await lstat(filename)
  } catch (error) {
    if (isIsolatedMissing(error)) return
    throw error
  }
  throw new Error('The proposed new path already exists')
}

function parentPaths(relative: string): string[] {
  const parts = normalizeIsolatedPath(relative)
  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'))
}

async function verifyParents(ctx: ApplyContext, parents: string[], missingAllowed: boolean): Promise<void> {
  await verifyRoot(ctx)
  for (const parent of parents) {
    const expected = ctx.createdDirectories.get(parent) ??
      (Object.hasOwn(ctx.manifest.directories, parent) ? ctx.manifest.directories[parent] : undefined)
    const absolute = path.join(ctx.manifest.root, parent)
    if (!expected && missingAllowed) return assertAbsent(absolute)
    if (!expected) throw new Error('A parent directory is missing from the source binding')
    await assertIsolatedDirectory(absolute, expected)
  }
}

async function verifyBefore(ctx: ApplyContext, change: ManifestChange, parents: string[]): Promise<void> {
  const absolute = path.join(ctx.manifest.root, change.path)
  if (!change.before) {
    await verifyParents(ctx, parents, true)
    return assertAbsent(absolute)
  }
  const before = await readIsolatedRegularFile(absolute, MAX_DIFF_FILE_BYTES, () => verifyParents(ctx, parents, false))
  if (!sameFileIdentity(before.identity, change.before)) throw new Error('The original file was changed or replaced')
}

async function ensureParents(ctx: ApplyContext, parents: string[]): Promise<void> {
  for (const [index, parent] of parents.entries()) {
    const expected = ctx.createdDirectories.get(parent) ??
      (Object.hasOwn(ctx.manifest.directories, parent) ? ctx.manifest.directories[parent] : undefined)
    if (expected) continue
    const parentPrefixes = parents.slice(0, index)
    const absolute = path.join(ctx.manifest.root, parent)
    await verifyParents(ctx, parentPrefixes, false)
    assertAuthorized(ctx.args)
    await mkdir(absolute, { mode: 0o755 })
    ctx.mutated = true
    await syncDirectory(path.dirname(absolute))
    ctx.createdDirectories.set(parent, await assertIsolatedDirectory(absolute))
  }
}

async function verifyAfter(ctx: ApplyContext, change: ManifestChange, parents: string[]): Promise<void> {
  const file = await readIsolatedRegularFile(path.join(ctx.manifest.root, change.path), MAX_DIFF_FILE_BYTES,
    () => verifyParents(ctx, parents, false))
  if (file.identity.sha256 !== change.newSha256 || file.identity.mode !== change.afterMode) {
    throw new Error('The resulting file did not match the approved bytes and mode')
  }
}

async function applyOne(ctx: ApplyContext, change: ManifestChange, parents: string[], bytes: Buffer, tempName: string): Promise<void> {
  if (change.afterMode === null || isExcludedIsolatedPath(change.path)) throw new Error('Ineligible changeset entry')
  await ensureParents(ctx, parents)
  await verifyParents(ctx, parents, false)
  const target = path.join(ctx.manifest.root, change.path)
  const directory = path.dirname(target)
  const temporary = path.join(directory, tempName)
  try {
    await writeFreshFile(temporary, bytes, change.afterMode)
    await verifyBefore(ctx, change, parents)
    assertAuthorized(ctx.args)
    if (change.before) {
      await rename(temporary, target)
      ctx.mutated = true
    } else {
      // link has exclusive-create semantics even if an external editor creates the target.
      await link(temporary, target)
      ctx.mutated = true
      await unlink(temporary)
    }
    await syncDirectory(directory)
    await verifyAfter(ctx, change, parents)
  } finally {
    await rm(temporary, { force: true })
  }
}

async function applyChangeset(stored: StoredChangeset, args: Decision): Promise<Journal> {
  const journal: Journal = { status: 'applying', appliedPaths: [] }
  const ctx: ApplyContext = { args, manifest: stored.manifest, createdDirectories: new Map(), mutated: false }
  const entries: { change: ManifestChange; parents: string[]; bytes: Buffer }[] = []
  try {
    await verifyRoot(ctx)
    for (const [index, change] of stored.manifest.changes.entries()) {
      journal.currentPath = change.path
      const parents = parentPaths(change.path)
      await verifyBefore(ctx, change, parents)
      if (change.before) await checkedBlob(stored, index, 'old', change.oldSha256)
      const bytes = await checkedBlob(stored, index, 'new', change.newSha256)
      entries.push({ change, parents, bytes })
    }
    for (const entry of entries) {
      journal.currentPath = entry.change.path
      journal.currentTemporary = `.agenthub-apply-${randomUUID()}`
      await writeJournal(stored.directory, stored.digest, journal)
      await applyOne(ctx, entry.change, entry.parents, entry.bytes, journal.currentTemporary)
      journal.appliedPaths.push(entry.change.path)
      delete journal.currentTemporary
      await writeJournal(stored.directory, stored.digest, journal)
    }
    for (const entry of entries) {
      journal.currentPath = entry.change.path
      await verifyAfter(ctx, entry.change, entry.parents)
    }
    assertAuthorized(args)
    return { status: 'applied', appliedPaths: journal.appliedPaths }
  } catch (error) {
    const pathLabel = journal.currentPath ? `${journal.currentPath}: ` : ''
    return {
      ...journal,
      status: ctx.mutated ? 'recovery_required' : 'conflict',
      error: `${pathLabel}${error instanceof Error ? error.message : 'Changeset application failed'}`,
    }
  }
}

export async function decideIsolatedChangeset(args: Decision): Promise<IsolatedChangesetView> {
  const stored = await readStored(args.conversationId, args.runId)
  if (!stored) throw new Error('Isolated changeset not found')
  return withSourceLock(stored.manifest.root, async () => {
    assertAuthorized(args)
    if (stored.digest !== args.digest) throw new Error('Isolated changeset digest did not match')
    const before = await readJournal(stored)
    if (args.decision === 'reject' && (before.status === 'pending' || before.status === 'unsupported')) {
      const next: Journal = { status: 'rejected', appliedPaths: [] }
      await writeJournal(stored.directory, stored.digest, next)
      return buildView(stored, next)
    }
    if (args.decision === 'apply' && before.status === 'pending') {
      const next = await applyChangeset(stored, args)
      await writeJournal(stored.directory, stored.digest, next)
      return buildView(stored, next)
    }
    return buildView(stored, before)
  })
}
