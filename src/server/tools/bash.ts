import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { eq } from 'drizzle-orm'
import { z } from 'zod'

import { db, schema } from '@/db/client'
import { classifyBashApproval, waitForBashApproval } from '@/server/bash-command-approval'
import { recordRunCommand } from '@/server/dispatch-run-evidence'
import { currentPlatform, type Platform } from '@/server/platform'
import { findBannedPattern } from '@/server/security'
import { assertPathWithinWorkspace, getEffectiveCwd } from '@/server/workspace-utils'

import type { ToolContext, ToolDef, ToolResult } from './types'
import { describeBashFailure } from './bash-failure'
import { BashOutputArchiveQuotaError, createBashOutputArchive, type BashOutputArchiveReceipt } from './bash-output-archive'

const ArgsSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
})

const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 15 * 60_000
const MAX_OUTPUT_CHARS = 10_000
const POSIX_ORPHANED_STDIO_GRACE_MS = 500
const POSIX_LOGIN_INTERACTIVE_SHELLS = new Set(['bash', 'zsh'])

export interface BashExecutionArgs {
  command: string
  cwd?: string
  timeoutMs?: number
  evidenceKind?: 'prepare' | 'verification'
}

interface ShellInvocation {
  cmd: string
  args: string[]
}

function readUserInfoShell(): string | null {
  try {
    return userInfo().shell ?? null
  } catch {
    return null
  }
}

function resolvePosixUserShell(): string | null {
  const candidates = [process.env.SHELL, readUserInfoShell()]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.startsWith('/') && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function buildPosixShellInvocation(command: string): ShellInvocation {
  const userShell = resolvePosixUserShell()
  if (!userShell) {
    return { cmd: 'sh', args: ['-c', command] }
  }

  const shellName = basename(userShell)
  if (POSIX_LOGIN_INTERACTIVE_SHELLS.has(shellName)) {
    return { cmd: userShell, args: ['-l', '-i', '-c', command] }
  }

  return { cmd: 'sh', args: ['-c', command] }
}

function buildShellInvocation(command: string, platform: Platform): ShellInvocation {
  if (platform === 'windows') {
    const preamble =
      "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new();"
    return {
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', `${preamble} ${command}`],
    }
  }
  return buildPosixShellInvocation(command)
}

function killProcessTree(
  child: ChildProcess,
  platform: Platform,
  signal: NodeJS.Signals = 'SIGTERM',
) {
  if (platform === 'windows' && typeof child.pid === 'number') {
    const killer = spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true })
    killer.on('error', () => {})
    return
  }
  if (typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? (error as { code?: unknown }).code : null
      if (code !== 'ESRCH') {
        child.kill(signal)
      }
      return
    }
  }
  child.kill(signal)
}

const PLATFORM = currentPlatform()

const DESCRIPTION_POSIX =
  'Run a shell command inside the workspace. Optional cwd must stay inside the workspace. POSIX uses the user login shell for zsh/bash ($SHELL -l -i -c) when available, otherwise sh -c. Use POSIX syntax: ls, grep, cat, git, npm, python, etc. Output capture shares a 10000 UTF-16 code unit limit across stdout and stderr, 30s timeout. Destructive commands (rm -rf /, sudo, fork bombs, curl | sh) are blocked. No interactive stdin. Do not leave persistent background servers running; start test servers only inside a command that cleans them up.'

const DESCRIPTION_WINDOWS =
  'Run a Windows PowerShell 5.1 command inside the workspace. Optional cwd must stay inside the workspace. ' +
  'CRITICAL: this is Windows, not Linux/macOS. You MUST use PowerShell syntax; POSIX flags like `-la`, `-rf` do not work. ' +
  'Examples of correct commands: `Get-ChildItem -Force` (NOT `ls -la`), `Get-Content file.txt` (NOT `cat`), ' +
  '`Select-String pattern file.txt` (NOT `grep`), `Remove-Item path` (NOT `rm`), `New-Item -ItemType Directory` (NOT `mkdir -p`), ' +
  '`Copy-Item src dst` (NOT `cp`), `Move-Item src dst` (NOT `mv`). git/npm/python/node work as usual. ' +
  'Output is decoded as UTF-8 with a shared 10000 UTF-16 code unit capture limit across stdout and stderr. ' +
  'Destructive commands (Remove-Item -Recurse -Force, format, shutdown, iex(iwr ...), reg delete, Set-ExecutionPolicy Unrestricted) are blocked. No interactive stdin. ' +
  'Do not leave persistent background servers running; start test servers only inside a command that cleans them up.'

const EXECUTION_RESULT_DESCRIPTION =
  'Check status, isError and failure against exitCode and interruption flags. Exit code 0 means normal completion only without timeout, abort or signal termination. Treat any nonzero code as failed execution with program-specific meaning. A null exit code means none was observed and cannot confirm success. Failures include failure.kind and failure.message. Output text does not override these facts. Read stdout and stderr from the actual pipes after shell redirection. Nonempty stderr alone does not indicate failure. output merges both streams and tool annotations and may be omitted when identical to a single stream. stdoutTruncated and stderrTruncated indicate text omitted by the shared size cap, not whether interrupted streams reached EOF. If outputArchive has an archiveId, use read_bash_output to search or read the saved pipes.'

/**
 * bash —— 在 workspace 内跑 shell 命令。详见 specs/07-tools.md, specs/11-platform.md。
 */
export const bashTool: ToolDef = {
  name: 'bash',
  description: `${PLATFORM === 'windows' ? DESCRIPTION_WINDOWS : DESCRIPTION_POSIX} ${EXECUTION_RESULT_DESCRIPTION}`,
  parameters: {
    type: 'object',
    required: ['command'],
    properties: {
      command: {
        type: 'string',
        description:
          PLATFORM === 'windows'
            ? 'PowerShell command to execute. Use cwd instead of Set-Location.'
            : 'Shell command to execute. Use cwd instead of cd.',
      },
      cwd: {
        type: 'string',
        description:
          'Optional workspace-relative directory to run from, such as "frontend" or "backend". It must resolve inside the workspace.',
      },
      timeoutMs: {
        type: 'number',
        description:
          'Optional timeout in milliseconds. Values are clamped to AgentHub safety bounds.',
      },
    },
  },
  async handler(args, ctx) {
    const parsed = ArgsSchema.safeParse(args)
    if (!parsed.success) {
      return { ok: false, error: `Invalid args: ${parsed.error.message}` }
    }

    return executeBashCommand(parsed.data, ctx)
  },
}

export async function executeBashCommand(
  args: BashExecutionArgs,
  ctx: ToolContext,
): Promise<ToolResult> {
  const banned = findBannedPattern(args.command, PLATFORM)
  if (banned) {
    return { ok: false, error: `Command rejected by safety policy: ${banned.source}` }
  }

  const workspace = await db.query.workspaces.findFirst({
    where: eq(schema.workspaces.conversationId, ctx.conversationId),
  })
  if (!workspace) return { ok: false, error: 'Workspace not found' }

  let cwd = getEffectiveCwd(workspace)
  if (args.cwd) {
    try {
      cwd = assertPathWithinWorkspace(workspace, args.cwd)
      if (!statSync(cwd).isDirectory()) {
        return { ok: false, error: `cwd is not a directory: ${args.cwd}` }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  if (ctx.abortSignal.aborted) return runShellCommand(args, cwd, ctx)

  const approval = classifyBashApproval(args.command, PLATFORM)
  if (approval.required) {
    const approved = await waitForBashApproval({
      conversationId: ctx.conversationId,
      agentId: ctx.agentId,
      runId: ctx.runId,
      command: args.command,
      cwd,
      reason: approval.reason,
      signal: ctx.abortSignal,
    })
    if (!approved && !ctx.abortSignal.aborted) {
      return { ok: false, error: `User rejected command execution: ${approval.reason}` }
    }
  }

  if (ctx.authorizeDispatch && !ctx.authorizeDispatch()) {
    return { ok: false, error: 'Dispatch workspace or permissions changed' }
  }
  return runShellCommand(args, cwd, ctx)
}

function runShellCommand(
  args: BashExecutionArgs,
  cwd: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const timeoutMs = clampTimeout(args.timeoutMs)
  const shell = buildShellInvocation(args.command, PLATFORM)

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let orphanedStdio = false
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let orphanedStdioTimer: ReturnType<typeof setTimeout> | null = null
    let child: ChildProcess
    let archive: ReturnType<typeof createBashOutputArchive> = null
    let outputArchive: BashOutputArchiveReceipt | undefined

    let buffer = ''
    let truncated = false
    const streams = {
      stdout: { decoder: new StringDecoder('utf8'), ended: false, eof: false, text: '', truncated: false },
      stderr: { decoder: new StringDecoder('utf8'), ended: false, eof: false, text: '', truncated: false },
    }
    type Pipe = keyof typeof streams

    const append = (pipe: Pipe, text: string) => {
      if (settled || text.length === 0) return
      let end = truncated ? 0 : Math.min(text.length, MAX_OUTPUT_CHARS - buffer.length)
      if (end > 0 && end < text.length
        && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff
        && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) {
        end -= 1
      }
      const retained = text.slice(0, end)
      buffer += retained
      streams[pipe].text += retained
      if (end < text.length) {
        truncated = true
        streams[pipe].truncated = true
      }
    }

    const receive = (pipe: Pipe, chunk: Buffer) => {
      if (settled || streams[pipe].ended) return
      archive?.write(pipe, chunk)
      append(pipe, streams[pipe].decoder.write(chunk))
    }

    const endStream = (pipe: Pipe) => {
      if (settled || streams[pipe].ended) return
      streams[pipe].ended = true
      append(pipe, streams[pipe].decoder.end())
    }

    const completePipe = (pipe: Pipe) => {
      streams[pipe].eof = true
      endStream(pipe)
    }

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (orphanedStdioTimer) clearTimeout(orphanedStdioTimer)
      ctx.abortSignal.removeEventListener('abort', onAbort)
    }

    const closeInheritedStdio = () => {
      child.stdout?.destroy()
      child.stderr?.destroy()
    }

    const finish = (result: ToolResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const finishClose = (exitCode: number | null, closeSignal: NodeJS.Signals | null) => {
      if (settled) return
      // Destroyed pipes may close without an end event.
      endStream('stdout')
      endStream('stderr')
      const note = timedOut
        ? `\n\n[KILLED after ${timeoutMs / 1000}s timeout]`
        : aborted
          ? '\n\n[KILLED after run abort]'
          : closeSignal
            ? `\n\n[KILLED by signal ${closeSignal}]`
            : ''
      const orphanNote = orphanedStdio
        ? '\n\n[STOPPED background processes after shell exit to close inherited stdio]'
        : ''
      const truncNote = truncated ? `\n\n[TRUNCATED at ${MAX_OUTPUT_CHARS} chars]` : ''
      const failure = describeBashFailure({ exitCode, signal: closeSignal, timedOut, aborted, timeoutMs })
      const commandFailed = failure !== undefined
      const interrupted = timedOut || aborted || orphanedStdio || closeSignal !== null || exitCode === null
      if (!truncated && !interrupted) {
        archive?.discard()
        outputArchive = undefined
      } else if (archive) {
        try {
          outputArchive = archive.finish(
            { stdout: streams.stdout.eof, stderr: streams.stderr.eof },
            interrupted,
          )
        } catch {
          archive.discard()
          outputArchive = { status: 'unavailable', reasons: ['archive_storage_failed'] }
        }
      }

      recordRunCommand(ctx.runId, {
        command: args.command,
        cwd,
        exitCode,
        timedOut,
        isError: commandFailed,
        ...(failure ? { error: failure.message } : {}),
        ...(args.evidenceKind === 'prepare' ? { prepare: true } : {}),
      })

      finish({
        ok: true,
        isError: commandFailed,
        value: {
          cwd,
          command: args.command,
          exitCode,
          output: buffer + truncNote + note + orphanNote,
          stdout: streams.stdout.text,
          stderr: streams.stderr.text,
          stdoutTruncated: streams.stdout.truncated,
          stderrTruncated: streams.stderr.truncated,
          truncated,
          timedOut,
          aborted,
          signal: closeSignal,
          isError: commandFailed,
          status: commandFailed ? 'failed' : 'completed',
          ...(failure ? { failure } : {}),
          ...(outputArchive ? { outputArchive } : {}),
        },
      })
    }

    const onAbort = () => {
      if (settled) return
      aborted = true
      killProcessTree(child, PLATFORM)
      closeInheritedStdio()
    }

    const finishSpawnError = (err: unknown) => {
      if (settled) return
      archive?.discard()
      const error = `Spawn failed: ${err instanceof Error ? err.message : String(err)}`
      recordRunCommand(ctx.runId, {
        command: args.command,
        cwd,
        exitCode: null,
        timedOut,
        isError: true,
        ...(args.evidenceKind === 'prepare' ? { prepare: true } : {}),
        error,
      })
      finish({ ok: false, error })
    }

    if (ctx.abortSignal.aborted) {
      aborted = true
      finishClose(null, null)
      return
    }

    if (ctx.bashOutputArchiveEnabled) {
      try {
        archive = createBashOutputArchive(ctx.conversationId)
        if (!archive) outputArchive = { status: 'unavailable', reasons: ['archive_reservations_exhausted'] }
      } catch (error) {
        const reason = error instanceof BashOutputArchiveQuotaError
          ? 'archive_storage_quota_exhausted'
          : 'archive_storage_failed'
        outputArchive = { status: 'unavailable', reasons: [reason] }
      }
    }

    try {
      child = spawn(shell.cmd, shell.args, {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: PLATFORM !== 'windows',
      })
    } catch (error) {
      finishSpawnError(error)
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => receive('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => receive('stderr', chunk))
    child.stdout?.on('end', () => completePipe('stdout'))
    child.stderr?.on('end', () => completePipe('stderr'))
    child.on('error', finishSpawnError)

    child.on('exit', (exitCode, closeSignal) => {
      if (settled || PLATFORM === 'windows') return
      orphanedStdioTimer = setTimeout(() => {
        if (settled) return
        orphanedStdio = true
        killProcessTree(child, PLATFORM)
        closeInheritedStdio()
        finishClose(exitCode ?? null, closeSignal)
      }, POSIX_ORPHANED_STDIO_GRACE_MS)
    })

    child.on('close', (exitCode, closeSignal) => {
      finishClose(exitCode ?? null, closeSignal)
    })

    timeoutTimer = setTimeout(() => {
      if (settled) return
      timedOut = true
      killProcessTree(child, PLATFORM)
      closeInheritedStdio()
    }, timeoutMs)
    ctx.abortSignal.addEventListener('abort', onAbort, { once: true })
    if (ctx.abortSignal.aborted) onAbort()
  })
}

function clampTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS
  return Math.max(MIN_TIMEOUT_MS, Math.min(timeoutMs, MAX_TIMEOUT_MS))
}
