import { z } from 'zod'

import {
  listStableMemories,
  listStableMemoryRevisions,
  StableMemoryError,
  writeStableMemory,
} from '@/server/stable-memory-service'
import { STABLE_MEMORY_LIMITS } from '@/shared/stable-memory'

export const runtime = 'nodejs'

const identifier = z.string().min(1).max(128)
const factId = z.uuid()
const confirmed = z.literal(true)
const fields = {
  label: z.string().trim().min(1).max(STABLE_MEMORY_LIMITS.labelChars),
  content: z.string().trim().min(1).max(STABLE_MEMORY_LIMITS.contentChars),
  sourceMessageId: identifier.nullable().default(null),
  expiresAt: z.int().positive().max(253_402_300_799_999).nullable().default(null),
}
const target = { factId, expectedRevision: z.int().positive() }
const bodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('save'), confirmed, agentId: identifier.nullable().default(null), ...fields }),
  z.strictObject({ action: z.literal('revise'), confirmed, ...target, ...fields }),
  z.strictObject({ action: z.literal('retire'), confirmed, ...target }),
])

interface RouteContext {
  params: Promise<{ id: string }>
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

function reportError(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return json({ error: '请求已取消' }, 409)
  if (error instanceof StableMemoryError) return json({ error: error.message }, error.status)
  return json({ error: '暂时无法访问会话记忆' }, 500)
}

async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader()
  if (!reader) throw new StableMemoryError('请求缺少内容')
  const bytes = new Uint8Array(STABLE_MEMORY_LIMITS.bodyBytes)
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (length + chunk.value.byteLength > bytes.byteLength) {
        void reader.cancel().catch(() => {})
        throw new StableMemoryError('请求内容超过 16 KiB')
      }
      bytes.set(chunk.value, length)
      length += chunk.value.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
  } catch (error) {
    if (error instanceof StableMemoryError) throw error
    throw new StableMemoryError('请求需要有效的 UTF-8 JSON')
  } finally {
    reader.releaseLock()
  }
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const { id } = await context.params
    const selectedFactId = new URL(request.url).searchParams.get('factId')
    if (selectedFactId === null) return json(listStableMemories(id))
    const parsed = factId.safeParse(selectedFactId)
    if (!parsed.success) return json({ error: '记忆 ID 无效' }, 400)
    return json({ revisions: listStableMemoryRevisions(id, parsed.data) })
  } catch (error) {
    return reportError(error, request.signal)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const origin = request.headers.get('origin')
    if (request.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== new URL(request.url).origin)) {
      return json({ error: '会话记忆仅接受来自当前应用的请求' }, 403)
    }
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return json({ error: '请求需要 application/json' }, 415)
    }
    const { id } = await context.params
    const parsed = bodySchema.safeParse(await readBody(request))
    if (!parsed.success) return json({ error: '请核对记忆字段并确认操作' }, 400)
    request.signal.throwIfAborted()
    return json({ fact: writeStableMemory(id, parsed.data) }, parsed.data.action === 'save' ? 201 : 200)
  } catch (error) {
    return reportError(error, request.signal)
  }
}
