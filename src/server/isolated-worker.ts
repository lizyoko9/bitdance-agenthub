import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { z } from 'zod'

import type { IsolatedFile, IsolatedSnapshot } from './isolated-workspace-types'
import { findBannedPattern } from './security'
import { describeBashFailure } from './tools/bash-failure'
import type { ToolResult } from './tools/types'

export interface IsolatedWorker {
  execute(name: 'fs_read' | 'fs_list' | 'fs_write' | 'bash', args: unknown, signal: AbortSignal): Promise<ToolResult>
  seal(signal: AbortSignal): Promise<IsolatedSnapshot>
  close(): Promise<void>
}

const execFileAsync = promisify(execFile)
export const MAX_ISOLATED_STAGE_FILES = 1000
export class IsolatedWorkerCleanupError extends Error {}
const MAX_WORKSPACE_BYTES = 100 * 1024 * 1024
const WORKSPACE_MOUNT = '/workspace:rw,exec,nosuid,nodev,size=100m,nr_inodes=2048,uid=65532,gid=65532,mode=0755'
const SCRATCH_MOUNT = '/tmp:rw,exec,nosuid,nodev,size=16m,nr_inodes=1024,mode=1777'
const MAX_FRAME_BYTES = Math.ceil(MAX_WORKSPACE_BYTES / 3) * 4 + 8192
const CONTROL_MS = 15_000
const IMAGE_LABEL = 'io.agenthub.isolated-worker'
const WORKER_VERSION = 2
const CAPS = ['CHOWN', 'DAC_OVERRIDE', 'KILL', 'SETGID', 'SETUID']

const FrameSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ready'), version: z.literal(WORKER_VERSION) }),
  z.object({ kind: z.literal('ok') }),
  z.object({ kind: z.literal('error'), message: z.string().max(512) }),
  z.object({ kind: z.literal('result'), value: z.unknown() }),
  z.object({ kind: z.literal('file'), path: z.string(), data: z.string(), mode: z.number().int().min(0).max(0o7777) }),
  z.object({ kind: z.literal('unsupported'), path: z.string() }),
  z.object({ kind: z.literal('sealed') }),
])

const OutputStreamFile = z.object({
  path: z.string().regex(/^\/tmp\/agenthub-output\/(?:[1-9]|1[0-6])\.(?:stdout|stderr)$/),
  retainedBytes: z.number().int().min(0).max(4 * 1024 * 1024),
  observedBytes: z.number().int().nonnegative(),
  complete: z.boolean(),
})

const BashStatusSchema = z.object({
  cwd: z.string(), command: z.string(), exitCode: z.number().int().nullable(),
  signal: z.string().regex(/^SIG[A-Z0-9]+$/).nullable(),
  timedOut: z.boolean(), aborted: z.boolean(), timeoutMs: z.number().int().positive(),
  stdout: z.string(), stderr: z.string(), output: z.string(), truncated: z.boolean(),
  stdoutTruncated: z.boolean(), stderrTruncated: z.boolean(),
  outputFiles: z.union([
    z.object({ status: z.enum(['available', 'partial']), stdout: OutputStreamFile, stderr: OutputStreamFile }),
    z.object({ status: z.literal('unavailable'), reason: z.enum(['worker_output_quota', 'worker_storage_unavailable']) }),
  ]).optional(),
}).refine(value => value.truncated === Boolean(value.outputFiles), 'Missing or unexpected isolated Bash output receipt')

type Frame = z.infer<typeof FrameSchema>
type DockerSettings = { hostArgs: string[]; image: string; env: NodeJS.ProcessEnv }

function dockerSettings(): DockerSettings {
  const image = process.env.AGENTHUB_ISOLATED_WORKER_IMAGE?.trim()
  if (!image || !/^sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('Isolated workspace requires a provisioned AGENTHUB_ISOLATED_WORKER_IMAGE (local immutable image ID)')
  }
  const socket = process.env.AGENTHUB_ISOLATED_DOCKER_SOCKET ?? (process.platform === 'darwin'
    ? path.join(homedir(), '.colima/default/docker.sock')
    : '/var/run/docker.sock')
  try {
    if (!path.isAbsolute(socket) || /[\r\n]/.test(socket) || !statSync(socket).isSocket()) {
      throw new Error('Unavailable local socket')
    }
  } catch {
    throw new Error('Isolated workspace requires an available local Docker Unix socket')
  }
  return {
    image,
    hostArgs: ['--host', `unix://${socket}`],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C', NODE_ENV: 'production' },
  }
}

async function docker(settings: DockerSettings, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await execFileAsync('docker', [...settings.hostArgs, ...args], {
    env: settings.env, timeout: CONTROL_MS, signal, maxBuffer: 128 * 1024, encoding: 'utf8',
  })
  return result.stdout
}

async function verify(settings: DockerSettings, signal?: AbortSignal): Promise<void> {
  try {
    const daemon = (await docker(settings, ['info', '--format', '{{.OSType}}'], signal)).trim()
    if (daemon !== 'linux') throw new Error('Unsupported Docker environment')
    const [image] = z.array(z.object({
      Id: z.string(), Os: z.string(),
      Config: z.object({ Labels: z.record(z.string(), z.string()) }),
    })).length(1).parse(JSON.parse(await docker(settings, ['image', 'inspect', settings.image], signal)))
    if (image.Id !== settings.image || image.Os !== 'linux' || image.Config.Labels[IMAGE_LABEL] !== String(WORKER_VERSION)) {
      throw new Error('Unexpected worker image')
    }
  } catch {
    signal?.throwIfAborted()
    throw new Error('Could not verify the local Linux Docker engine and v2 isolated worker image. Rebuild docker/isolated-worker and set AGENTHUB_ISOLATED_WORKER_IMAGE to its immutable ID.')
  }
}

export async function verifyIsolatedWorkerAvailable(signal?: AbortSignal): Promise<void> {
  await verify(dockerSettings(), signal)
}

function containerOptions(name: string, image: string): string[] {
  return ['create', '--name', name, '--label', IMAGE_LABEL + '=' + WORKER_VERSION,
    '--interactive', '--pull=never', '--network=none', '--ipc=none', '--cgroupns=private',
    '--read-only', '--user=0:0', '--pids-limit=64', '--cpus=1', '--memory=512m',
    '--memory-swap=512m', '--log-driver=none', '--restart=no', '--no-healthcheck', '--security-opt=no-new-privileges',
    '--cap-drop=ALL', ...CAPS.map(cap => `--cap-add=${cap}`),
    '--tmpfs', WORKSPACE_MOUNT, '--tmpfs', SCRATCH_MOUNT, image]
}

async function verifyContainer(settings: DockerSettings, name: string, signal: AbortSignal): Promise<void> {
  const [state] = z.array(z.object({
    Image: z.string(),
    Mounts: z.array(z.object({ Type: z.string(), Destination: z.string() })),
    HostConfig: z.object({
      NetworkMode: z.string(), PidMode: z.string(), IpcMode: z.string(), ReadonlyRootfs: z.boolean(),
      Privileged: z.boolean(), NanoCpus: z.number(), Memory: z.number(), MemorySwap: z.number(),
      PidsLimit: z.number(), SecurityOpt: z.array(z.string()), CapAdd: z.array(z.string()),
      CapDrop: z.array(z.string()), Tmpfs: z.record(z.string(), z.string()),
      Binds: z.array(z.unknown()).nullable(), Devices: z.array(z.unknown()).nullable(),
    }),
  })).length(1).parse(JSON.parse(await docker(settings, ['container', 'inspect', name], signal)))
  const host = state.HostConfig
  if (state.Image !== settings.image || state.Mounts.some(mount =>
    mount.Type !== 'tmpfs' || !['/workspace', '/tmp'].includes(mount.Destination))
    || host.Binds?.length || host.Devices?.length || host.Privileged || host.NetworkMode !== 'none'
    || host.PidMode !== '' || host.IpcMode !== 'none' || !host.ReadonlyRootfs || host.NanoCpus !== 1_000_000_000
    || host.Memory !== 512 * 1024 * 1024 || host.MemorySwap !== host.Memory || host.PidsLimit !== 64
    || !host.SecurityOpt.includes('no-new-privileges') || host.CapDrop.join(',') !== 'ALL'
    || host.CapAdd.map(cap => cap.replace(/^CAP_/, '')).sort().join(',') !== CAPS.join(',')
    || Object.keys(host.Tmpfs).sort().join(',') !== '/tmp,/workspace'
    || host.Tmpfs['/workspace'] !== WORKSPACE_MOUNT.slice('/workspace:'.length)
    || host.Tmpfs['/tmp'] !== SCRATCH_MOUNT.slice('/tmp:'.length)) {
    throw new Error('Docker did not admit the required isolated worker constraints')
  }
}

async function removeContainer(settings: DockerSettings, name: string): Promise<void> {
  try {
    await docker(settings, ['container', 'rm', '--force', name]).catch((error: unknown) => {
      if (!/No such (container|object)/i.test(String((error as { stderr?: unknown })?.stderr ?? ''))) throw error
    })
    const remaining = await docker(settings, ['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.ID}}'])
    if (remaining.trim()) throw new Error('Isolated worker still exists after removal')
  } catch (cause) {
    throw new IsolatedWorkerCleanupError('Could not verify isolated worker cleanup', { cause })
  }
}

async function* readLines(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let pending: Buffer[] = []
  let size = 0
  for await (const chunk of source) {
    let index = 0
    while (index < chunk.length) {
      const newline = chunk.indexOf(10, index)
      const part = chunk.subarray(index, newline < 0 ? chunk.length : newline)
      size += part.length
      if (size > MAX_FRAME_BYTES) throw new Error('Isolated worker response exceeds its transfer limit')
      pending.push(part)
      if (newline < 0) break
      yield Buffer.concat(pending, size)
      pending = []
      size = 0
      index = newline + 1
    }
  }
  if (size) throw new Error('Isolated worker response was interrupted')
}

function bounded<T>(operation: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
    const abort = () => { cleanup(); reject(signal.reason) }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('Isolated worker did not confirm completion'))
    }, timeoutMs)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

function safeRelativePath(relative: string): boolean {
  return Buffer.byteLength(relative) <= 4096 && !relative.includes('\\') && !relative.includes('\0')
    && relative.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

class DockerWorker implements IsolatedWorker {
  private child: ChildProcessWithoutNullStreams
  private lines: AsyncGenerator<Buffer>
  private closing?: Promise<void>
  private running = false
  private sealed = false

  constructor(private settings: DockerSettings, private name: string) {
    this.child = spawn('docker', [...settings.hostArgs, 'start', '--attach', '--interactive', name], {
      env: settings.env,
      stdio: 'pipe',
    })
    this.child.on('error', () => this.child.stdout.destroy())
    this.child.stdin.on('error', () => this.child.stdout.destroy())
    this.child.stderr.resume()
    this.lines = readLines(this.child.stdout)
  }

  private async next(signal: AbortSignal, timeout = CONTROL_MS): Promise<Frame> {
    const line = await bounded(this.lines.next(), signal, timeout)
    if (line.done) throw new Error('Isolated worker terminated before confirming completion')
    return FrameSchema.parse(JSON.parse(line.value.toString('utf8')))
  }

  private send(operation: object, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const body = JSON.stringify(operation) + '\n'
    if (Buffer.byteLength(body) > MAX_FRAME_BYTES) throw new Error('Isolated worker input exceeds its transfer limit')
    return bounded(new Promise<void>((resolve, reject) => {
      this.child.stdin.write(body, error => error ? reject(error) : resolve())
    }), signal, CONTROL_MS)
  }

  async stage(files: IsolatedFile[], signal: AbortSignal): Promise<void> {
    const ready = await this.next(signal)
    if (ready.kind !== 'ready') throw new Error('Isolated worker did not prove its runtime constraints')
    for (const file of files) {
      await this.send({ op: 'stage', path: file.path, data: file.bytes.toString('base64'), mode: file.mode }, signal)
      if ((await this.next(signal)).kind !== 'ok') throw new Error('Isolated worker rejected the staged snapshot')
    }
    await this.send({ op: 'start' }, signal)
    if ((await this.next(signal)).kind !== 'ok') throw new Error('Isolated worker did not activate the workspace')
  }

  private async dispatch<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (this.running || this.closing || this.sealed) throw new Error('Isolated worker is unavailable for another operation')
    this.running = true
    try {
      signal.throwIfAborted()
      return await work()
    } catch (error) {
      await this.close()
      throw error
    } finally {
      this.running = false
    }
  }

  execute(name: 'fs_read' | 'fs_list' | 'fs_write' | 'bash', args: unknown, signal: AbortSignal): Promise<ToolResult> {
    if (name === 'bash' && args && typeof args === 'object' && 'command' in args && typeof args.command === 'string') {
      const banned = findBannedPattern(args.command, 'posix')
      if (banned) return Promise.resolve({ ok: false, error: `Command rejected by safety policy: ${banned.source}` })
    }
    return this.dispatch(signal, async () => {
      await this.send({ op: name, args }, signal)
      const requested = args && typeof args === 'object' && 'timeoutMs' in args && Number.isSafeInteger(args.timeoutMs)
        ? Number(args.timeoutMs) : 30_000
      const deadline = name === 'bash' ? Math.max(1000, Math.min(requested, 15 * 60_000)) + CONTROL_MS : CONTROL_MS
      const result = await this.next(signal, deadline)
      if (result.kind === 'error') return { ok: false, error: result.message }
      if (result.kind !== 'result') throw new Error('Isolated worker returned an unexpected tool response')
      if (name !== 'bash') return { ok: true, value: result.value }
      const { timeoutMs, ...value } = BashStatusSchema.parse(result.value)
      const failure = describeBashFailure({ ...value, timeoutMs, signal: value.signal as NodeJS.Signals | null })
      return { ok: true, isError: !!failure, value: { ...value, isError: !!failure,
        status: failure ? 'failed' : 'completed', ...(failure && { failure }) } }
    })
  }

  seal(signal: AbortSignal): Promise<IsolatedSnapshot> {
    return this.dispatch(signal, async () => {
      await this.send({ op: 'seal' }, signal)
      const files: IsolatedFile[] = []
      const unsupported: string[] = []
      const visited = new Set<string>()
      let bytes = 0
      for (;;) {
        const frame = await this.next(signal)
        if (frame.kind === 'sealed') {
          this.sealed = true
          return { files, unsupported }
        }
        if ((frame.kind !== 'file' && frame.kind !== 'unsupported') || !safeRelativePath(frame.path)
          || visited.has(frame.path) || visited.size >= 2047) throw new Error('Isolated worker snapshot failed path validation')
        visited.add(frame.path)
        if (frame.kind === 'unsupported') {
          unsupported.push(frame.path)
        } else {
          const contents = Buffer.from(frame.data, 'base64')
          bytes += contents.length
          if (bytes > MAX_WORKSPACE_BYTES || contents.toString('base64') !== frame.data) {
            throw new Error('Isolated worker snapshot exceeds its byte limit or contains malformed data')
          }
          files.push({ path: frame.path, mode: frame.mode, bytes: contents })
        }
      }
    })
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      this.child.stdin.end()
      try {
        await removeContainer(this.settings, this.name)
      } finally {
        this.child.kill()
      }
    })()
  }
}

export async function startIsolatedWorker(initialFiles: IsolatedFile[], signal: AbortSignal): Promise<IsolatedWorker> {
  if (initialFiles.length > MAX_ISOLATED_STAGE_FILES || new Set(initialFiles.map(file => file.path)).size !== initialFiles.length
    || initialFiles.some(file => !safeRelativePath(file.path) || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)
    || initialFiles.reduce((size, file) => size + file.bytes.length, 0) > MAX_WORKSPACE_BYTES) {
    throw new Error('Initial isolated workspace snapshot exceeds its limits or contains unsupported paths')
  }
  const settings = dockerSettings()
  await verify(settings, signal)
  const name = `agenthub-isolated-${randomUUID()}`
  let worker: DockerWorker | undefined
  try {
    await docker(settings, containerOptions(name, settings.image), signal)
    await verifyContainer(settings, name, signal)
    worker = new DockerWorker(settings, name)
    await worker.stage(initialFiles, signal)
    return worker
  } catch (error) {
    if (worker) await worker.close()
    else await removeContainer(settings, name)
    signal.throwIfAborted()
    throw new Error('Isolated workspace could not start with the required constraints', { cause: error })
  }
}
