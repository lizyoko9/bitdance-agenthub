import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'

import { z } from 'zod'

import { isPathWithin } from '@/server/workspace-utils'

const MAX_PAGE_BYTES = 16 * 1024
const SHA256_PATTERN = '^[a-fA-F0-9]{64}$'

export const textPageSchema = z.object({
  offsetBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  maxBytes: z.number().int().min(4).max(MAX_PAGE_BYTES).default(MAX_PAGE_BYTES),
  expectedSha256: z.string().regex(new RegExp(SHA256_PATTERN)).optional(),
}).strict().refine((page) => page.offsetBytes === 0 || page.expectedSha256 !== undefined, {
  path: ['expectedSha256'],
  message: 'Required for a nonzero offset',
})

export const textPageParameter = {
  type: 'object',
  additionalProperties: false,
  properties: {
    offsetBytes: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
    maxBytes: { type: 'integer', minimum: 4, maximum: MAX_PAGE_BYTES, default: MAX_PAGE_BYTES },
    expectedSha256: { type: 'string', pattern: SHA256_PATTERN,
      description: 'Required for a nonzero offset. Use the sha256 returned by the prior page.' },
  },
}

export type TextPageRequest = z.infer<typeof textPageSchema>

/** Offsets address the decoded UTF-8 text, including the extracted text for PDFs. */
export function createTextPage(text: string, request: TextPageRequest | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!request && Buffer.byteLength(text, 'utf8') <= MAX_PAGE_BYTES) return undefined

  const { offsetBytes = 0, maxBytes = MAX_PAGE_BYTES, expectedSha256 } = request ?? {}
  const source = Buffer.from(text, 'utf8')
  const sha256 = createHash('sha256').update(source).digest('hex')
  if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== sha256) {
    throw new Error('Text page SHA-256 mismatch. Start again at offsetBytes 0 without expectedSha256.')
  }
  if (offsetBytes > source.length) throw new Error(`Text page offset exceeds ${source.length} bytes`)
  if (offsetBytes < source.length && (source[offsetBytes] & 0xc0) === 0x80) {
    throw new Error('Text page offset is inside a UTF-8 code point')
  }
  let end = Math.min(offsetBytes + maxBytes, source.length)
  while (end < source.length && (source[end] & 0xc0) === 0x80) end--
  const contentChunk = source.toString('utf8', offsetBytes, end)
  signal.throwIfAborted()
  return {
    encoding: 'utf8' as const,
    sha256,
    totalBytes: source.length,
    offsetBytes,
    nextOffsetBytes: end < source.length ? end : null,
    contentChunk,
  }
}

/** Read a bounded snapshot from the same scoped file descriptor throughout the operation. */
export async function readScopedFile(
  absolutePath: string,
  root: string,
  maxBytes: number,
  signal: AbortSignal,
  prefixBytes?: number,
) {
  signal.throwIfAborted()
  if (!isPathWithin(absolutePath, root)) throw new Error('Text source is outside its permitted workspace')

  const [canonicalRoot, canonicalPath] = await Promise.all([realpath(root), realpath(absolutePath)])
  if (!isPathWithin(canonicalPath, canonicalRoot)) throw new Error('Text source is outside its permitted workspace')
  signal.throwIfAborted()

  // A symlink substituted after realpath cannot be opened as the final path component.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const handle = await open(canonicalPath, flags)
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new Error('Text source is not a file')
    if (before.size > maxBytes) throw new Error(`File too large (${before.size} bytes > ${maxBytes} byte limit)`)

    const bytes = Buffer.allocUnsafe(Math.min(before.size, prefixBytes ?? before.size))
    let position = 0
    while (position < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, position, bytes.length - position, position)
      if (bytesRead === 0) throw new Error('Text source changed while it was being read')
      position += bytesRead
    }

    const [after, currentPath] = await Promise.all([handle.stat(), realpath(absolutePath)])
    if (currentPath !== canonicalPath) throw new Error('Text source changed while it was being read')
    const current = await stat(currentPath)
    if (
      after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      || current.dev !== before.dev || current.ino !== before.ino
    ) {
      throw new Error('Text source changed while it was being read')
    }
    signal.throwIfAborted()
    return { bytes, size: before.size }
  } finally {
    await handle.close()
  }
}
