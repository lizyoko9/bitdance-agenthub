import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'

import { sqlite as defaultSqlite } from '@/db/client'

import type { SearchHit } from '@/shared/types'

export interface SearchOptions {
  query: string
  limit?: number
  offset?: number
  conversationId?: string
  role?: 'user' | 'agent'
  fallback?: 'like'
  /** Injected for testing. */
  db?: Database.Database
}

export interface SearchResult {
  hits: SearchHit[]
  total: number
  tookMs: number
  error?: 'INVALID_QUERY'
}

function escapeSnippetText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function maybeQuote(s: string): string {
  if (s.endsWith('*')) return s
  if (s.includes('(')) return s
  if (s.includes('-')) return `"${s.replace(/"/g, '""')}"`
  return s
}

export async function searchMessages(opts: SearchOptions): Promise<SearchResult> {
  const trimmed = opts.query.trim()
  if (!trimmed) return { hits: [], total: 0, tookMs: 0 }

  const target = opts.db ?? defaultSqlite
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100)
  const offset = Math.max(opts.offset ?? 0, 0)

  const start = Date.now()
  const shortQuery = opts.fallback === 'like'
  const filters = {
    query: shortQuery ? trimmed : maybeQuote(trimmed),
    conversationId: opts.conversationId ?? null,
    role: opts.role ?? null,
  }
  const position = 'instr(lower(messages_fts.content), lower(@query))'
  const matches = `
    FROM messages_fts
    JOIN messages m ON m.rowid = messages_fts.rowid
    JOIN conversations c ON c.id = m.conversation_id
    LEFT JOIN agents a ON a.id = m.agent_id
    WHERE ${shortQuery ? position + ' > 0' : 'messages_fts MATCH @query'}
      AND (@conversationId IS NULL OR m.conversation_id = @conversationId)
      AND (@role IS NULL OR m.role = @role)`
  // Delimiters are private to this query so stored markup cannot create a highlight.
  const marker = randomUUID()
  const open = marker + 'start'
  const close = marker + 'end'
  const snippet = shortQuery
    ? `substr(messages_fts.content, max(1, ${position} - 30), 80)`
    : "snippet(messages_fts, 0, @open, @close, '…', 12)"
  try {
    return target.transaction(() => {
      const rows = target.prepare(`
        SELECT m.id AS messageId, m.conversation_id AS conversationId, m.role,
          m.agent_id AS agentId, m.created_at AS createdAt, c.title AS conversationTitle,
          a.name AS agentName, a.avatar AS agentAvatar, ${snippet} AS snippetHtml
        ${matches}
        ORDER BY ${shortQuery ? 'm.created_at DESC, m.rowid DESC' : 'bm25(messages_fts), m.rowid'}
        LIMIT @limit OFFSET @offset`).all({ ...filters, open, close, limit, offset }) as SearchHit[]
      const pageEndsResults = rows.length < limit && (offset === 0 || rows.length > 0)
      const total = pageEndsResults
        ? offset + rows.length
        : target.prepare(`SELECT count(*) ${matches}`).pluck().get(filters) as number
      const hits = rows.map(row => {
        const text = escapeSnippetText(row.snippetHtml)
        return { ...row, snippetHtml: shortQuery ? text : text.replaceAll(open, '<mark>').replaceAll(close, '</mark>') }
      })
      return { hits, total, tookMs: Date.now() - start }
    })()
  } catch (err) {
    if (!shortQuery && err instanceof Error && /fts5|SQLITE_ERROR|unterminated string/.test(err.message)) {
      return { hits: [], total: 0, tookMs: Date.now() - start, error: 'INVALID_QUERY' }
    }
    throw err
  }
}

export async function countSearchMatches(query: string): Promise<number> {
  const r = await searchMessages({ query })
  return r.total
}