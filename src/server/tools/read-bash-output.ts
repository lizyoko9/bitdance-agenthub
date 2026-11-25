import { isUtf8 } from 'node:buffer'
import type { FileHandle } from 'node:fs/promises'

import { z } from 'zod'

import { openBashOutputArchive } from './bash-output-archive'
import type { ToolDef } from './types'

const MAX_RANGE_BYTES = 4_096
const SEARCH_BLOCK_BYTES = 64 * 1024
const MAX_QUERY_BYTES = 256
const MAX_MATCHES = 20

const common = {
  archiveId: z.string().regex(/^bao_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/),
  stream: z.enum(['stdout', 'stderr']),
  offsetBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
}
const ArgsSchema = z.discriminatedUnion('action', [
  z.object({ ...common, action: z.literal('search'),
    query: z.string().min(1).refine(query => Buffer.byteLength(query, 'utf8') <= MAX_QUERY_BYTES),
    limit: z.number().int().min(1).max(MAX_MATCHES).default(10),
  }).strict(),
  z.object({ ...common, action: z.literal('read'),
    maxBytes: z.number().int().min(4).max(MAX_RANGE_BYTES).default(MAX_RANGE_BYTES),
  }).strict(),
])

export const readBashOutputTool: ToolDef = {
  name: 'read_bash_output',
  description: 'Search or read archived native Bash stdout or stderr for this conversation. Use the archiveId in the Bash outputArchive receipt. Search a case-sensitive literal to get byte offsets, then read one bounded range at a match. The complete flag refers to archived pipe coverage; a partial archive may omit evidence.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['archiveId', 'stream', 'action'],
    properties: {
      archiveId: { type: 'string', description: 'Opaque ID from the Bash outputArchive receipt' },
      stream: { type: 'string', enum: ['stdout', 'stderr'] },
      action: { type: 'string', enum: ['search', 'read'] },
      offsetBytes: { type: 'integer', minimum: 0, default: 0 },
      query: { type: 'string', description: 'Required for search, case-sensitive literal, 1 to 256 UTF-8 bytes' },
      limit: { type: 'integer', minimum: 1, maximum: MAX_MATCHES, default: 10, description: 'Search only' },
      maxBytes: { type: 'integer', minimum: 4, maximum: MAX_RANGE_BYTES, default: MAX_RANGE_BYTES, description: 'Read only, maximum raw bytes' },
    },
  },
  async handler(args, ctx) {
    if (!ctx.bashOutputArchiveEnabled) return { ok: false, error: 'Bash output archive unavailable' }
    const parsed = ArgsSchema.safeParse(args)
    if (!parsed.success) return { ok: false, error: 'Invalid Bash output archive arguments' }

    const { archiveId, stream, offsetBytes } = parsed.data
    const signal = ctx.abortSignal
    let handle: FileHandle | undefined
    try {
      signal.throwIfAborted()
      const opened = await openBashOutputArchive(ctx.conversationId, archiveId, stream)
      if (!opened) return { ok: false, error: 'Bash output archive unavailable' }
      const { bytes, sha256, complete, expiresAt } = opened
      handle = opened.handle
      signal.throwIfAborted()
      if (offsetBytes > bytes) return { ok: false, error: 'Bash output offset exceeds archived extent' }

      const evidence = { archiveId, stream, bytes, sha256, complete }
      let result
      if (parsed.data.action === 'search') {
        result = await searchLiteral(handle, bytes, offsetBytes, Buffer.from(parsed.data.query), parsed.data.limit, signal)
      } else {
        const range = await readText(handle, bytes, offsetBytes, parsed.data.maxBytes, signal)
        if (!range) return { ok: false, error: 'Bash output offset is inside a UTF-8 code point' }
        result = range
      }

      await opened.assertUnchanged()
      signal.throwIfAborted()
      await handle.close()
      handle = undefined
      signal.throwIfAborted()
      if (Date.now() >= expiresAt) return { ok: false, error: 'Bash output archive unavailable' }
      return { ok: true, value: { ...evidence, ...result } }
    } catch {
      return { ok: false, error: signal.aborted ? 'Bash output read cancelled' : 'Bash output archive unavailable' }
    } finally {
      await handle?.close().catch(() => {})
    }
  },
}

async function readBytes(handle: FileHandle, offset: number, length: number, signal: AbortSignal): Promise<Buffer> {
  const data = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(data, filled, length - filled, offset + filled)
    if (bytesRead === 0) throw new Error('Unexpected end of Bash output archive')
    filled += bytesRead
  }
  return data
}

async function searchLiteral(
  handle: FileHandle, bytes: number, offset: number, needle: Buffer, limit: number, signal: AbortSignal,
) {
  const matches: { offsetBytes: number }[] = []
  while (offset < bytes) {
    const span = Math.min(SEARCH_BLOCK_BYTES, bytes - offset)
    const data = await readBytes(handle, offset, Math.min(span + needle.length - 1, bytes - offset), signal)
    let next = 0
    for (let index = data.indexOf(needle, next); index >= 0 && index < span; index = data.indexOf(needle, next)) {
      matches.push({ offsetBytes: offset + index })
      next = index + needle.length
      if (matches.length === limit) {
        return { matches, nextOffsetBytes: offset + next < bytes ? offset + next : null }
      }
    }
    offset += Math.max(span, next)
  }
  return { matches, nextOffsetBytes: null }
}

function utf8BoundaryAt(buffer: Buffer, cut: number): number {
  if (cut >= buffer.length || (buffer[cut] & 0xc0) !== 0x80) return cut
  for (let lead = cut - 1; lead >= 0 && cut - lead <= 3; lead--) {
    const first = buffer[lead]
    if ((first & 0xc0) === 0x80) continue
    const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1
    const end = lead + width
    return end > cut && end <= buffer.length && isUtf8(buffer.subarray(lead, end)) ? lead : cut
  }
  return cut
}

async function readText(handle: FileHandle, bytes: number, offset: number, maxBytes: number, signal: AbortSignal) {
  const start = Math.max(0, offset - 3)
  const end = Math.min(offset + maxBytes, bytes)
  const bufferedEnd = Math.min(end + 3, bytes)
  const data = await readBytes(handle, start, bufferedEnd - start, signal)
  const contentStart = offset - start
  if (utf8BoundaryAt(data, contentStart) !== contentStart) return null
  const contentEnd = utf8BoundaryAt(data, end - start)
  const next = start + contentEnd
  return {
    offsetBytes: offset,
    nextOffsetBytes: next < bytes ? next : null,
    content: data.toString('utf8', contentStart, contentEnd),
  }
}
