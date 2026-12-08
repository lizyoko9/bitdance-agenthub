import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import { SearchResultItem } from '../components/search-result-item'
import { runMessageSearchMigration } from '../db/migrate-add-message-search'
import { searchMessages } from './search-service'

function makeDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL
    );
    CREATE TABLE agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar TEXT NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      agent_id TEXT,
      parts TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
  db.prepare(`INSERT INTO conversations (id, title) VALUES (?, ?)`)
    .run('c1', 'First conv')
  db.prepare(`INSERT INTO conversations (id, title) VALUES (?, ?)`)
    .run('c2', 'Second conv')
  db.prepare(`INSERT INTO agents (id, name, avatar) VALUES (?, ?, ?)`)
    .run('a1', 'Claude', '🤖')
  runMessageSearchMigration(db)
  return db
}

function insertMessage(
  db: Database.Database,
  id: string, convId: string, role: string,
  parts: unknown[], status = 'complete', agentId: string | null = null,
) {
  db.prepare(
    `INSERT INTO messages (id, conversation_id, role, agent_id, parts, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, convId, role, agentId, JSON.stringify(parts), status, Date.now())
}

describe('searchMessages (FTS5 path)', () => {
  let db: Database.Database
  beforeEach(() => { db = makeDb() })
  afterEach(() => { db.close() })

  it('returns empty result for empty query', async () => {
    const r = await searchMessages({ query: '', db: db as Database.Database })
    expect(r.hits).toEqual([])
    expect(r.total).toBe(0)
  })

  it('returns empty result for whitespace query', async () => {
    const r = await searchMessages({ query: '   ', db: db as Database.Database })
    expect(r.hits).toEqual([])
    expect(r.total).toBe(0)
  })

  it('matches English prefix with snippet', async () => {
    insertMessage(db, 'm1', 'c1', 'user', [
      { type: 'text', content: 'rendering pipeline discussion' },
    ])
    const r = await searchMessages({ query: 'render*', db: db as Database.Database })
    expect(r.total).toBe(1)
    expect(r.hits[0].messageId).toBe('m1')
    expect(r.hits[0].snippetHtml).toContain('<mark>')
  })

  it('matches Chinese substring (3+ chars)', async () => {
    insertMessage(db, 'm1', 'c1', 'user', [
      { type: 'text', content: '渲染管线优化方案' },
    ])
    const r = await searchMessages({ query: '渲染管', db: db as Database.Database })
    expect(r.total).toBe(1)
  })

  it('returns conversationTitle and agentName via JOIN', async () => {
    insertMessage(db, 'm1', 'c2', 'agent', [
      { type: 'text', content: 'switching to opus model' },
    ], 'complete', 'a1')
    const r = await searchMessages({ query: 'opus', db: db as Database.Database })
    expect(r.hits[0].conversationTitle).toBe('Second conv')
    expect(r.hits[0].agentName).toBe('Claude')
    expect(r.hits[0].agentAvatar).toBe('🤖')
  })

  it('filters by conversationId', async () => {
    insertMessage(db, 'm1', 'c1', 'user', [{ type: 'text', content: 'shared term' }])
    insertMessage(db, 'm2', 'c2', 'user', [{ type: 'text', content: 'shared term' }])
    const r = await searchMessages({ query: 'shared', conversationId: 'c1', db: db as Database.Database })
    expect(r.total).toBe(1)
    expect(r.hits[0].conversationId).toBe('c1')
  })

  it('respects limit', async () => {
    for (let i = 0; i < 5; i++) {
      insertMessage(db, `m${i}`, 'c1', 'user', [{ type: 'text', content: 'bulk' }])
    }
    const r = await searchMessages({ query: 'bulk', limit: 2, db: db as Database.Database })
    expect(r.hits.length).toBe(2)
  })

  it('returns error code for invalid FTS5 syntax', async () => {
    const r = await searchMessages({ query: '(unclosed', db: db as Database.Database })
    expect(r.hits).toEqual([])
    expect(r.error).toBe('INVALID_QUERY')
  })

  it('LIKE fallback matches short Chinese query', async () => {
    insertMessage(db, 'm1', 'c1', 'user', [
      { type: 'text', content: '模型切换问题' },
    ])
    const r = await searchMessages({ query: '模型', fallback: 'like', db: db as Database.Database })
    expect(r.total).toBe(1)
    // LIKE path snippet has no <mark>
    expect(r.hits[0].snippetHtml).not.toContain('<mark>')
  })

  it('LIKE fallback filters by conversationId', async () => {
    insertMessage(db, 'm1', 'c1', 'user', [{ type: 'text', content: '共同' }])
    insertMessage(db, 'm2', 'c2', 'user', [{ type: 'text', content: '共同' }])
    const r = await searchMessages({
      query: '共同', fallback: 'like', conversationId: 'c2', db: db as Database.Database,
    })
    expect(r.total).toBe(1)
    expect(r.hits[0].conversationId).toBe('c2')
  })

  it.each([undefined, 'like'] as const)('returns the filtered total on partial and empty pages with fallback %s', async fallback => {
    for (let i = 0; i < 5; i++) {
      insertMessage(db, `m${i}`, 'c1', 'user', [{ type: 'text', content: 'hello!' }])
    }
    insertMessage(db, 'other', 'c2', 'user', [{ type: 'text', content: 'hello!' }])
    insertMessage(db, 'agent', 'c1', 'agent', [{ type: 'text', content: 'hello!' }])
    const opts = { query: 'hello', limit: 2, conversationId: 'c1', role: 'user', fallback, db } as const
    for (const [offset, pageSize] of [[0, 2], [4, 1], [8, 0]]) {
      const result = await searchMessages({ ...opts, offset })
      expect(result.hits).toHaveLength(pageSize)
      expect(result.total).toBe(5)
    }
  })

  it('searches only finished text in short queries and treats wildcard characters literally', async () => {
    insertMessage(db, 'text', 'c1', 'user', [{ type: 'text', content: '模型 10%_ ABC' }])
    insertMessage(db, 'private', 'c1', 'agent', [{ type: 'thinking', content: '模型 10%_ ABC' }])
    insertMessage(db, 'stream', 'c1', 'agent', [{ type: 'text', content: '模型 10%_ ABC' }], 'streaming')
    insertMessage(db, 'unrelated', 'c1', 'user', [{ type: 'text', content: '普通消息' }])
    for (const query of ['模型', '%_', 'ab']) {
      const result = await searchMessages({ db, query, fallback: 'like' })
      expect(result.hits.map(hit => hit.messageId)).toEqual(['text'])
      expect(result.hits[0].snippetHtml).toBe('模型 10%_ ABC')
    }
    expect((await searchMessages({ db, query: 'type', fallback: 'like' })).total).toBe(0)
  })

  it('renders source markup as literal text and highlights only a full-text match', async () => {
    insertMessage(db, 'tag', 'c1', 'user', [{ type: 'text', content: '<mark>cat&' }])
    for (const fallback of [undefined, 'like'] as const) {
      const { hits } = await searchMessages({ db, query: 'cat', fallback })
      const expected = fallback ? '&lt;mark&gt;cat&amp;' : '&lt;mark&gt;<mark>cat</mark>&amp;'
      expect(hits[0].snippetHtml).toBe(expected)
      const html = renderToStaticMarkup(createElement(SearchResultItem, { hit: hits[0], active: false, onClick() {} }))
      expect(html).toContain(expected)
    }
  })

  it('defaultSqlite is a raw better-sqlite3 connection with .prepare()', async () => {
    // Regression test: production path must work without injecting db.
    // The Drizzle wrapper has .run()/.all() but NOT .prepare(); a previous
    // version used `as unknown as Database.Database` and crashed at runtime.
    const { sqlite } = await import('@/db/client')
    expect(typeof (sqlite as unknown as { prepare?: unknown }).prepare).toBe('function')
  })
})
