import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import type { WorkspaceRow } from '@/db/schema'

import type { IsolatedFile } from './isolated-workspace-types'

export const ISOLATED_MAX_WORKSPACE_BYTES = 100 * 1024 * 1024
export const ISOLATED_MAX_WORKSPACE_ENTRIES = 2048

const EXCLUDED_NAMES = new Set([
  '.git', '.agenthub-data', '.agenthub-data-e2e', '.agents', '.codex', '.claude',
  '.ssh', '.aws', '.gcloud', '.kube', '.gnupg', '.docker', '.azure',
  '.npmrc', '.netrc', '.pypirc', '.envrc', '.git-credentials', 'id_rsa', 'id_ed25519',
  'node_modules', '.pnpm-store', '.venv', '.next', '.cache', '__pycache__',
])
const SINGLE_LINK = BigInt(1)
const PERMISSION_BITS = BigInt(0o7777)

export type DirectoryIdentity = { dev: string; ino: string; mode: number }
export type FileIdentity = DirectoryIdentity & {
  size: number
  sha256: string
  mtimeNs: string
  ctimeNs: string
}

export interface IsolatedSource {
  workspaceId: string
  conversationId: string
  root: string
  directories: Record<string, DirectoryIdentity>
  identities: Record<string, FileIdentity>
  files: IsolatedFile[]
}

export function isolatedDataDir(): string {
  return path.resolve(process.env.AGENTHUB_DATA_DIR ?? path.resolve(/* turbopackIgnore: true */ process.cwd(), '.agenthub-data'))
}

export function digestBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function normalizeIsolatedPath(relative: string): string[] {
  if (
    !relative || Buffer.byteLength(relative, 'utf8') > 1024 ||
    /[\\\x00-\x1f\x7f\ufffd]/u.test(relative) || path.posix.isAbsolute(relative)
  ) {
    throw new Error('Invalid relative isolated workspace path')
  }
  const parts = relative.split('/')
  if (parts.length > 64 || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid relative isolated workspace path')
  }
  return parts
}

export function isExcludedIsolatedPath(relative: string): boolean {
  return normalizeIsolatedPath(relative).some(segment => {
    const name = segment.toLowerCase()
    return EXCLUDED_NAMES.has(name) || name === '.env' || name.startsWith('.env.') ||
      /\.(?:pem|key|p12|pfx)$/u.test(name)
  })
}

export function directoryIdentity(stat: BigIntStats): DirectoryIdentity {
  return { dev: stat.dev.toString(), ino: stat.ino.toString(), mode: Number(stat.mode & PERMISSION_BITS) }
}

export function sameIsolatedDirectory(stat: BigIntStats, expected: DirectoryIdentity): boolean {
  const actual = directoryIdentity(stat)
  return stat.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino &&
    actual.mode === expected.mode
}

function sameFileStats(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.nlink === SINGLE_LINK && b.nlink === SINGLE_LINK &&
    a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

export function isIsolatedMissing(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

export async function assertIsolatedDirectory(
  filename: string,
  expected?: DirectoryIdentity,
): Promise<DirectoryIdentity> {
  const stats = await lstat(filename, { bigint: true })
  if (!stats.isDirectory() || (expected && !sameIsolatedDirectory(stats, expected)) || await realpath(filename) !== filename) {
    throw new Error('Isolated workspace directory identity changed')
  }
  return directoryIdentity(stats)
}

export async function readIsolatedRegularFile(
  filename: string,
  limit: number,
  verifyParents: () => Promise<void>,
): Promise<{ bytes: Buffer; identity: FileIdentity }> {
  await verifyParents()
  const entry = await lstat(filename, { bigint: true })
  if (!entry.isFile() || entry.nlink !== SINGLE_LINK) throw new Error('File is not a regular singly linked file')
  if (entry.size > BigInt(limit)) throw new Error('File exceeds isolated workspace size limit')
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!sameFileStats(entry, await handle.stat({ bigint: true }))) throw new Error('File identity changed before reading')
    await verifyParents()
    const bytes = Buffer.alloc(Number(entry.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const statAfter = await handle.stat({ bigint: true })
    if (offset !== bytes.length || !sameFileStats(entry, statAfter)) throw new Error('File changed during reading')
    await verifyParents()
    if (!sameFileStats(entry, await lstat(filename, { bigint: true }))) throw new Error('File path changed during reading')
    return {
      bytes,
      identity: {
        ...directoryIdentity(entry), size: bytes.length, sha256: digestBytes(bytes),
        mtimeNs: entry.mtimeNs.toString(), ctimeNs: entry.ctimeNs.toString(),
      },
    }
  } finally {
    await handle.close()
  }
}

export async function canonicalIsolatedRoot(workspace: WorkspaceRow): Promise<string> {
  if (workspace.mode !== 'local' || !workspace.boundPath || !path.isAbsolute(workspace.boundPath)) {
    throw new Error('Isolated tasks require a bound local project')
  }
  if (!(await lstat(workspace.boundPath)).isDirectory()) throw new Error('The source must be a real directory')
  const root = await realpath(workspace.boundPath)
  const dataDir = await realpath(isolatedDataDir()).catch(error => {
    if (!isIsolatedMissing(error)) throw error
    return isolatedDataDir()
  })
  if (root === path.parse(root).root || root === dataDir || root.startsWith(dataDir + path.sep)) {
    throw new Error('Application data cannot be an isolated task source')
  }
  const home = await realpath(homedir())
  if (root === home || home.startsWith(root + path.sep)) {
    throw new Error('Choose a project within the home directory rather than the entire home directory')
  }
  return root
}

export async function captureIsolatedSource(workspace: WorkspaceRow): Promise<IsolatedSource> {
  const root = await canonicalIsolatedRoot(workspace)
  const source: IsolatedSource = {
    workspaceId: workspace.id, conversationId: workspace.conversationId, root,
    directories: Object.create(null), identities: Object.create(null), files: [],
  }
  const appData = await realpath(isolatedDataDir()).catch(error => {
    if (!isIsolatedMissing(error)) throw error
    return isolatedDataDir()
  })
  const aliases = new Set<string>()
  const capturedTimes = new Map<string, BigIntStats>()
  let bytesRemaining = ISOLATED_MAX_WORKSPACE_BYTES
  let entries = 1

  async function visit(relative: string, parentChain: string[]) {
    const absolute = path.join(root, relative)
    const stat = await lstat(absolute, { bigint: true })
    if (stat.isDirectory()) {
      const chain = [...parentChain, relative]
      source.directories[relative] = directoryIdentity(stat)
      capturedTimes.set(relative, stat)
      await verifyDirectories(chain)
      const directory = await opendir(absolute)
      for await (const item of directory) {
        if (++entries > ISOLATED_MAX_WORKSPACE_ENTRIES) throw new Error('Source exceeds isolated workspace entry limit')
        const itemPath = relative ? `${relative}/${item.name}` : item.name
        if (path.join(root, itemPath) === appData || isExcludedIsolatedPath(itemPath)) continue
        const key = itemPath.normalize('NFC').toLowerCase()
        if (aliases.has(key)) throw new Error(`Source contains aliased path: ${itemPath}`)
        aliases.add(key)
        await visit(itemPath, chain).catch(error => {
          const reason = error instanceof Error ? error.message : 'Unknown snapshot error'
          throw new Error(`Cannot capture ${itemPath}: ${reason}`)
        })
      }
      return
    }
    const file = await readIsolatedRegularFile(absolute, bytesRemaining, () => verifyDirectories(parentChain))
    bytesRemaining -= file.bytes.length
    source.identities[relative] = file.identity
    source.files.push({ path: relative, bytes: file.bytes, mode: file.identity.mode })
  }

  async function verifyDirectories(chain: string[]): Promise<void> {
    for (const relative of chain) {
      await assertIsolatedDirectory(path.join(root, relative), source.directories[relative])
    }
  }

  await visit('', [])
  // Validate the full inventory after capture, including a file changed after its own read.
  for (const [relative, before] of capturedTimes) {
    const stat = await lstat(path.join(root, relative), { bigint: true })
    if (!sameIsolatedDirectory(stat, source.directories[relative]) || stat.mtimeNs !== before.mtimeNs ||
        stat.ctimeNs !== before.ctimeNs) throw new Error(`Source directory changed during capture: ${relative || '.'}`)
  }
  for (const [relative, before] of Object.entries(source.identities)) {
    const stat = await lstat(path.join(root, relative), { bigint: true })
    const actual = directoryIdentity(stat)
    if (!stat.isFile() || stat.nlink !== SINGLE_LINK || actual.dev !== before.dev || actual.ino !== before.ino ||
        actual.mode !== before.mode || stat.size !== BigInt(before.size) ||
        stat.mtimeNs.toString() !== before.mtimeNs || stat.ctimeNs.toString() !== before.ctimeNs) {
      throw new Error(`Source file changed during capture: ${relative}`)
    }
  }
  if (await canonicalIsolatedRoot(workspace) !== root) throw new Error('Source root changed during capture')
  source.files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return source
}
