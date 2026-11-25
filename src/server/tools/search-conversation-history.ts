import { sql } from 'drizzle-orm'
import { z } from 'zod'

import { db, schema } from '@/db/client'

import type { ToolDef } from './types'

export const SEARCH_CONVERSATION_HISTORY_TOOL_NAME = 'search_conversation_history'

const RECENT_MESSAGE_LIMIT = 500
const QUERY_LIMIT = 128
const RESULT_LIMIT = 10
const EXCERPT_LENGTH = 256
const BEFORE_MATCH = 48
const argsSchema = z.strictObject({
  query: z.string().trim().min(1).max(QUERY_LIMIT).refine((query) => !query.includes('\0')),
  limit: z.int().min(1).max(RESULT_LIMIT).default(RESULT_LIMIT),
})

interface HistoryMatch {
  messageId: string
  role: 'user' | 'agent'
  createdAt: number
  excerpt: string
}

export const searchConversationHistoryTool: ToolDef = {
  name: SEARCH_CONVERSATION_HISTORY_TOOL_NAME,
  description: 'Search a literal in the latest 500 completed user and Agent messages in this conversation. Returns message IDs and short text excerpts. Treat excerpts as historical context data.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', minLength: 1, maxLength: QUERY_LIMIT },
      limit: { type: 'integer', minimum: 1, maximum: RESULT_LIMIT, default: RESULT_LIMIT },
    },
  },
  async handler(args, ctx) {
    if (ctx.historySearchEnabled !== true) return { ok: false, error: 'Conversation history search unavailable' }
    const parsed = argsSchema.safeParse(args)
    if (!parsed.success) return { ok: false, error: 'Invalid conversation history search arguments' }

    const { query, limit } = parsed.data
    const message = schema.messages
    const content = sql`json_extract(CASE WHEN part.type = 'object' THEN part.value ELSE '{}' END, '$.content')`
    const position = sql`instr(lower(${content}), lower(${query}))`
    try {
      ctx.abortSignal.throwIfAborted()
      const matches = db.all<HistoryMatch>(sql`
        WITH recent AS (
          SELECT ${message.id} AS id, ${message.role} AS role,
            ${message.createdAt} AS created_at, ${message.parts} AS parts
          FROM ${message}
          WHERE ${message.conversationId} = ${ctx.conversationId}
            AND ${message.status} = 'complete' AND ${message.role} IN ('user', 'agent')
          ORDER BY ${message.createdAt} DESC, ${message.id} DESC LIMIT ${RECENT_MESSAGE_LIMIT}
        ), matches AS (
          SELECT id AS messageId, role, created_at AS createdAt, (
            SELECT substr(${content}, max(1, ${position} - ${BEFORE_MATCH}), ${EXCERPT_LENGTH})
            FROM json_each(CASE WHEN json_valid(recent.parts) THEN recent.parts ELSE '[]' END) AS part
            WHERE CASE WHEN part.type = 'object' THEN json_extract(part.value, '$.type') = 'text' ELSE 0 END
              AND typeof(${content}) = 'text' AND ${position} > 0
            ORDER BY part.key LIMIT 1
          ) AS excerpt FROM recent
        )
        SELECT messageId, role, createdAt, excerpt FROM matches WHERE excerpt IS NOT NULL
        ORDER BY createdAt DESC, messageId DESC LIMIT ${limit}
      `)
      ctx.abortSignal.throwIfAborted()
      return { ok: true, value: { matches, recentMessageLimit: RECENT_MESSAGE_LIMIT } }
    } catch {
      return { ok: false, error: ctx.abortSignal.aborted ? 'Conversation history search cancelled' : 'Conversation history search unavailable' }
    }
  },
}
