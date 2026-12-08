import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { startIsolatedWorker, verifyIsolatedWorkerAvailable } from './isolated-worker'

const withDocker = process.env.AGENTHUB_ISOLATED_WORKER_DOCKER_TEST === '1'
const signal = () => new AbortController().signal

afterEach(() => vi.unstubAllEnvs())

it('refuses an unpinned image before contacting Docker', async () => {
  vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', 'ubuntu:latest')
  await expect(verifyIsolatedWorkerAvailable()).rejects.toThrow(/immutable image ID/)
})

describe.skipIf(!withDocker)('local Docker isolated worker', () => {
  it('pages raw stdout and stderr from a single execution and reports retention limits', async () => {
    const worker = await startIsolatedWorker([], signal())
    const bash = (command: string) => worker.execute('bash', { command }, signal())
    try {
      const command = `printf x >> count; python3 -c 'import sys; sys.stdout.write("x"*32000+"🔎END"); sys.stderr.write("ERR"*5000)'; exit 23`
      const first = await bash(command)
      expect(first).toMatchObject({ ok: true, isError: true, value: {
        exitCode: 23, truncated: true, outputFiles: {
          status: 'available',
          stdout: { path: '/tmp/agenthub-output/1.stdout', retainedBytes: 32007, observedBytes: 32007, complete: true },
          stderr: { path: '/tmp/agenthub-output/1.stderr', retainedBytes: 15000, observedBytes: 15000, complete: true },
        },
      } })
      const page = await bash('tail -c 7 /tmp/agenthub-output/1.stdout; tail -c 3 /tmp/agenthub-output/1.stderr >&2; test ! -w /tmp/agenthub-output/1.stdout')
      expect(page).toMatchObject({ ok: true, value: { exitCode: 0, stdout: '🔎END', stderr: 'ERR', truncated: false } })
      expect(page).not.toHaveProperty('value.outputFiles')

      const limit = 4 << 20
      const large = await bash(`python3 -c 'import sys; sys.stdout.buffer.write(b"x"*${limit + 1})'`)
      expect(large).toMatchObject({ ok: true, value: { exitCode: 0, outputFiles: {
        status: 'partial', stdout: { retainedBytes: limit, observedBytes: limit + 1, complete: false },
        stderr: { retainedBytes: 0, observedBytes: 0, complete: true },
      } } })
      await expect(bash(`python3 -c 'import sys; sys.stdout.buffer.write(b"x"*${limit})'`))
        .resolves.toMatchObject({ ok: true, value: { exitCode: 0, outputFiles: { status: 'unavailable', reason: 'worker_output_quota' } } })
      await expect(bash('tail -c 7 /tmp/agenthub-output/1.stdout'))
        .resolves.toMatchObject({ ok: true, value: { stdout: '🔎END' } })
      expect(await worker.seal(signal())).toEqual({ files: [{ path: 'count', bytes: Buffer.from('x'), mode: 0o644 }], unsupported: [] })
    } finally {
      await worker.close()
    }
  }, 30_000)

  it('preserves tool results under scratch pressure and bounds the number of retained outputs', async () => {
    const worker = await startIsolatedWorker([], signal())
    const bash = (command: string) => worker.execute('bash', { command }, signal())
    const preview = "python3 -c 'print(\"x\"*10001,end=\"\")'"
    try {
      await expect(bash('dd if=/dev/zero of=/tmp/scratch-fixture bs=1M count=16 2>/dev/null; ' + preview))
        .resolves.toMatchObject({ ok: true, value: { exitCode: 0, truncated: true,
          outputFiles: { status: 'unavailable', reason: 'worker_storage_unavailable' } } })
      await expect(bash('rm /tmp/scratch-fixture')).resolves.toMatchObject({ ok: true, value: { exitCode: 0 } })
      for (let call = 1; call <= 16; call++) {
        await expect(bash(preview)).resolves.toMatchObject({ ok: true, value: {
          outputFiles: { status: 'available', stdout: { path: `/tmp/agenthub-output/${call}.stdout` } },
        } })
      }
      await expect(bash(preview)).resolves.toMatchObject({ ok: true, value: {
        outputFiles: { status: 'unavailable', reason: 'worker_output_quota' },
      } })
      await expect(bash('wc -c < /tmp/agenthub-output/1.stdout')).resolves.toMatchObject({ ok: true, value: { stdout: '10001\n' } })
      expect(await worker.seal(signal())).toEqual({ files: [], unsupported: [] })
    } finally {
      await worker.close()
    }
  }, 30_000)

  it('shares a bounded workspace, leaves the original untouched and seals honest output', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'agenthub-worker-test-'))
    const marker = path.join(root, 'host-only.txt')
    const source = path.join(root, 'file.txt')
    writeFileSync(marker, 'not inside the worker')
    writeFileSync(source, 'initial')
    vi.stubEnv('OPENAI_API_KEY', 'offline-host-sentinel')
    const worker = await startIsolatedWorker([{ path: 'file.txt', mode: 0o644, bytes: readFileSync(source) }], signal())
    try {
      const preflight = await worker.execute('bash', {
        command: "printf 'uid='; id -u; printf 'interfaces='; ls /sys/class/net; test ! -e /var/run/docker.sock",
      }, signal())
      expect(preflight).toMatchObject({ ok: true, value: { exitCode: 0, stdout: 'uid=65532\ninterfaces=lo\n' } })
      const boundaries = await worker.execute('bash', {
        command: "test ! -w /usr && test -z \"${OPENAI_API_KEY:-}\" && test ! -e " + JSON.stringify(marker),
      }, signal())
      expect(boundaries).toMatchObject({ ok: true, value: { exitCode: 0 } })
      await expect(worker.execute('fs_read', { path: marker }, signal())).resolves.toMatchObject({ ok: false })
      await expect(worker.execute('fs_write', { path: 'file.txt', content: 'tool text' }, signal()))
        .resolves.toMatchObject({ ok: true })
      await expect(worker.execute('bash', { command: "cat file.txt; printf 'ERR' >&2; printf shell > file.txt; exit 23" }, signal()))
        .resolves.toMatchObject({ ok: true, isError: true, value: {
          exitCode: 23, stdout: 'tool text', stderr: 'ERR', failure: { kind: 'nonzero_exit' },
        } })
      await expect(worker.execute('fs_read', { path: '/workspace/file.txt' }, signal()))
        .resolves.toMatchObject({ ok: true, value: { content: 'shell' } })
      await expect(worker.execute('bash', { command: "ln -s file.txt link" }, signal()))
        .resolves.toMatchObject({ ok: true, value: { exitCode: 0 } })
      await expect(worker.execute('fs_read', { path: 'link' }, signal())).resolves.toMatchObject({ ok: false })
      await expect(worker.execute('fs_write', { path: 'link', content: 'fake' }, signal()))
        .resolves.toMatchObject({ ok: false })
      await expect(worker.execute('bash', { command: "printf 'partial'; sleep 5", timeoutMs: 1000 }, signal()))
        .resolves.toMatchObject({ ok: true, isError: true, value: {
          timedOut: true, stdout: 'partial', failure: { kind: 'timeout' },
        } })
      const snapshot = await worker.seal(signal())
      expect(snapshot).toEqual({ files: [{ path: 'file.txt', bytes: Buffer.from('shell'), mode: 0o644 }], unsupported: ['link'] })
      expect(readFileSync(source, 'utf8')).toBe('initial')
      await expect(worker.execute('fs_read', { path: 'file.txt' }, signal())).rejects.toThrow(/unavailable/)
    } finally {
      await worker.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('cancels the real task before accepting a snapshot', async () => {
    const worker = await startIsolatedWorker([], signal())
    try {
      const abort = new AbortController()
      const call = worker.execute('bash', { command: 'sleep 20' }, abort.signal)
      const settled = expect(call).rejects.toThrow('cancel isolated run')
      setTimeout(() => abort.abort(new Error('cancel isolated run')), 100)
      await settled
      await expect(worker.seal(signal())).rejects.toThrow(/unavailable/)
    } finally {
      await worker.close()
    }
  }, 20_000)
})
