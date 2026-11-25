import { z } from 'zod'

import {
  createSkillCandidate,
  listSkillCandidates,
  publishSkillCandidate,
  retireSkillCandidate,
  reviseSkillCandidate,
  SkillCandidateError,
} from '@/server/skill-candidate-service'
import {
  SKILL_CATEGORY_MAX, SKILL_DESCRIPTION_MAX, SKILL_INSTRUCTION_MAX, SKILL_NAME_MAX,
} from '@/shared/skill-validation'

export const runtime = 'nodejs'

const idSchema = z.string().min(1).max(128)
const revisionSchema = z.number().int().positive()
const bodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), runId: idSchema }),
  z.strictObject({
    action: z.literal('revise'),
    candidateId: idSchema,
    expectedRevision: revisionSchema,
    draft: z.strictObject({
      name: z.string().trim().min(1).max(SKILL_NAME_MAX),
      description: z.string().trim().min(1).max(SKILL_DESCRIPTION_MAX),
      category: z.string().trim().min(1).max(SKILL_CATEGORY_MAX),
      instruction: z.string().trim().min(1).max(SKILL_INSTRUCTION_MAX),
    }),
  }),
  z.strictObject({
    action: z.literal('publish'),
    candidateId: idSchema,
    expectedRevision: revisionSchema,
    reviewed: z.literal(true),
  }),
  z.strictObject({ action: z.literal('retire'), candidateId: idSchema, revision: revisionSchema }),
])

interface RouteContext {
  params: Promise<{ id: string }>
}

const MAX_BODY_BYTES = 128 * 1024

async function readBody(request: Request): Promise<unknown> {
  const body = request.body?.getReader()
  if (!body) throw new SkillCandidateError('请求缺少内容', 400)
  const bytes = new Uint8Array(MAX_BODY_BYTES)
  let length = 0
  try {
    for (;;) {
      const chunk = await body.read()
      if (chunk.done) break
      if (length + chunk.value.byteLength > bytes.length) {
        await body.cancel()
        throw new SkillCandidateError('请求内容超过 128 KiB', 400)
      }
      bytes.set(chunk.value, length)
      length += chunk.value.byteLength
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
  } catch (error) {
    if (error instanceof SkillCandidateError) throw error
    throw new SkillCandidateError('请求需要有效的 UTF-8 JSON', 400)
  } finally {
    body.releaseLock()
  }
}

function reportError(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return Response.json({ error: '已取消' }, { status: 409 })
  if (error instanceof SkillCandidateError) return Response.json({ error: error.message }, { status: error.status })
  return Response.json({ error: '候选 Skill 服务暂时无法完成请求' }, { status: 500 })
}

export async function GET(request: Request, context: RouteContext) {
  try {
    return Response.json(listSkillCandidates((await context.params).id))
  } catch (error) {
    return reportError(error, request.signal)
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    const origin = request.headers.get('origin')
    if (request.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== new URL(request.url).origin)) {
      return Response.json({ error: '候选 Skill 仅接受来自当前应用的请求' }, { status: 403 })
    }
    if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      return Response.json({ error: '请求需要 application/json' }, { status: 415 })
    }
    const { id } = await context.params
    const parsed = bodySchema.safeParse(await readBody(request))
    if (!parsed.success) return Response.json({ error: '请核对草稿内容和版本' }, { status: 400 })
    request.signal.throwIfAborted()
    const body = parsed.data
    switch (body.action) {
      case 'create':
        return Response.json(createSkillCandidate(id, body.runId))
      case 'revise':
        return Response.json(reviseSkillCandidate(id, body.candidateId, body.expectedRevision, body.draft))
      case 'publish':
        return Response.json(publishSkillCandidate(id, body.candidateId, body.expectedRevision, body.reviewed))
      case 'retire':
        return Response.json(retireSkillCandidate(id, body.candidateId, body.revision))
    }
  } catch (error) {
    return reportError(error, request.signal)
  }
}
