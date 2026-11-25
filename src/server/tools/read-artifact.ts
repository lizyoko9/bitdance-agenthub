import { createHash } from 'node:crypto'

import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { db, schema } from '@/db/client'

import type { ToolDef } from './types'

const MAX_PAGE_BYTES = 16 * 1024
const PageSchema = z.object({
  offsetBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  maxBytes: z.number().int().min(4).max(MAX_PAGE_BYTES).default(MAX_PAGE_BYTES),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
}).strict()

const ArgsSchema = z.object({
  artifactId: z.string().min(1),
  page: PageSchema.optional(),
})

export const readArtifactTool: ToolDef = {
  name: 'read_artifact',
  description: 'Read an existing artifact in the current conversation. Without paging, returns its full content; opted-in Custom runs automatically receive page zero for saved JSON above 16 KiB. Optional page reads exact UTF-8 stored JSON fragments; request maxBytes from 4..16384 and receive at most that many raw bytes ending at a complete code point. Resume with nextOffsetBytes and the returned sha256 as expectedSha256. Concatenate contentChunk values to reconstruct the JSON; the raw limit excludes envelope and escaping overhead.',
  parameters: {
    type: 'object',
    required: ['artifactId'],
    properties: {
      artifactId: { type: 'string', description: 'Id of the artifact, format art_xxx' },
      page: {
        type: 'object',
        additionalProperties: false,
        properties: {
          offsetBytes: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
          maxBytes: { type: 'integer', minimum: 4, maximum: MAX_PAGE_BYTES, default: MAX_PAGE_BYTES },
          expectedSha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$',
            description: 'Required for every nonzero offset; use the digest returned by the previous page.' },
        },
      },
    },
  },
  async handler(args, ctx) {
    const parsed = ArgsSchema.safeParse(args)
    if (!parsed.success) {
      return { ok: false, error: `Invalid args: ${parsed.error.message}` }
    }

    const { artifactId, page } = parsed.data
    const where = and(eq(schema.artifacts.id, artifactId), eq(schema.artifacts.conversationId, ctx.conversationId))
    if (!page && ctx.artifactPagingEnabled !== true) {
      const artifact = await db.query.artifacts.findFirst({ where })
      if (!artifact) return { ok: false, error: `Artifact not found: ${artifactId}` }
      return {
        ok: true,
        value: { id: artifact.id, type: artifact.type, title: artifact.title,
          content: artifact.content, version: artifact.version },
      }
    }

    if (ctx.abortSignal.aborted) return { ok: false, error: `Artifact read cancelled: ${artifactId}` }
    const artifact = await db.select({
      id: schema.artifacts.id,
      type: schema.artifacts.type,
      title: schema.artifacts.title,
      version: schema.artifacts.version,
      contentJson: sql<string>`CAST(${schema.artifacts.content} AS TEXT)`,
    }).from(schema.artifacts).where(where).get()
    if (!artifact) {
      return { ok: false, error: `Artifact not found: ${artifactId}` }
    }

    if (ctx.abortSignal.aborted) return { ok: false, error: `Artifact read cancelled: ${artifactId}` }
    const source = Buffer.from(artifact.contentJson, 'utf8')
    if (!page && source.length <= MAX_PAGE_BYTES) {
      const content: unknown = JSON.parse(artifact.contentJson)
      if (ctx.abortSignal.aborted) return { ok: false, error: `Artifact read cancelled: ${artifactId}` }
      return {
        ok: true,
        value: { id: artifact.id, type: artifact.type, title: artifact.title,
          content, version: artifact.version },
      }
    }

    const { offsetBytes = 0, maxBytes = MAX_PAGE_BYTES, expectedSha256 } = page ?? {}
    if (offsetBytes > 0 && expectedSha256 === undefined) {
      return { ok: false, error: 'Artifact page continuation requires expectedSha256' }
    }
    const sha256 = createHash('sha256').update(source).digest('hex')
    if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== sha256) {
      return { ok: false, error: `Artifact SHA-256 mismatch: ${artifactId}` }
    }
    if (offsetBytes > source.length) {
      return { ok: false, error: `Artifact page offset exceeds ${source.length} bytes` }
    }
    if (offsetBytes < source.length && (source[offsetBytes] & 0xc0) === 0x80) {
      return { ok: false, error: 'Artifact page offset is inside a UTF-8 code point' }
    }
    let end = Math.min(offsetBytes + maxBytes, source.length)
    while (end < source.length && (source[end] & 0xc0) === 0x80) end--
    const contentChunk = source.subarray(offsetBytes, end).toString('utf8')
    if (ctx.abortSignal.aborted) return { ok: false, error: `Artifact read cancelled: ${artifactId}` }

    return {
      ok: true,
      value: {
        id: artifact.id,
        type: artifact.type,
        version: artifact.version,
        page: { encoding: 'utf8-json', sha256, totalBytes: source.length, offsetBytes,
          nextOffsetBytes: end < source.length ? end : null, contentChunk },
      },
    }
  },
}
