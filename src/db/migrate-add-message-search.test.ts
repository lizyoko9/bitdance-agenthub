import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'

import { runMessageSearchMigration } from './migrate-add-message-search'

function makeDb() {
  const db = new Database(':memory:')
  // Minimal messages schema required by the migration
  db.exec(`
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
  return db
}

describe('runMessageSearchMigration', () => {
  let db: Database.Database
  beforeEach(() => { db = makeDb() })
  afterEach(() => { db.close() })

  it('creates messages_fts virtual table', () => {
    runMessageSearchMigration(db)
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages_fts'")
      .get()
    expect(row).toBeDefined()
  })

  it('creates three triggers', () => {
    runMessageSearchMigration(db)
    const triggers = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'messages_fts_%'",
      )
      .all() as { name: string }[]
    const names = triggers.map((t) => t.name).sort()
    expect(names).toEqual(['messages_fts_ad', 'messages_fts_ai', 'messages_fts_au'])
  })

  it('is idempotent (running twice does not throw)', () => {
    runMessageSearchMigration(db)
    expect(() => runMessageSearchMigration(db)).not.toThrow()
  })

  it('backfills existing text parts from messages', () => {
    db.prepare(
      `INSERT INTO messages (id, conversation_id, role, parts, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('m1', 'c1', 'user', JSON.stringify([
      { type: 'text', content: 'hello world' },
      { type: 'thinking', content: 'internal note' },
      { type: 'text', content: 'goodbye' },
    ]), 'complete', 1)

    runMessageSearchMigration(db)

    const rows = db.prepare('SELECT content FROM messages_fts ORDER BY rowid').all() as { content: string }[]
    // thinking is excluded; multiple text parts are concatenated into one FTS row per message
    expect(rows.length).toBe(1)
    expect(rows[0].content).toContain('hello world')
    expect(rows[0].content).toContain('goodbye')
    expect(rows[0].content).not.toContain('internal note')
  })

  it('skips streaming, malformed and non-text history without changing source rows', () => {
    const insert = db.prepare("INSERT INTO messages VALUES (?, 'c1', 'user', NULL, ?, ?, 0)")
    insert.run('stream', '[{"type":"text","content":"unfinished"}]', 'streaming')
    insert.run('bad', 'broken json', 'complete')
    insert.run('object', '{"item":{"type":"text","content":"not a parts array"}}', 'complete')
    insert.run('private', '[{"type":"thinking","content":"unpublished"}]', 'complete')
    insert.run('mixed', '["legacy",null,{"type":"text","content":"final"}]', 'aborted')
    runMessageSearchMigration(db)
    expect(db.prepare('SELECT content FROM messages_fts').pluck().all()).toEqual(['final'])
    expect(db.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(5)

    db.exec("UPDATE messages SET status='streaming' WHERE id='mixed'")
    expect(db.prepare('SELECT count(*) FROM messages_fts').pluck().get()).toBe(0)
  })

  it.each(['missing', 'obsolete'])('repairs a %s trigger and its stale search data', state => {
    runMessageSearchMigration(db)
    db.exec(`DROP TRIGGER messages_fts_ai;
      INSERT INTO messages VALUES ('m', 'c1', 'user', NULL, '[{"type":"text","content":"restored"}]', 'complete', 0);
      INSERT INTO messages_fts(rowid, content) VALUES (75, 'orphan');`)
    if (state === 'obsolete') {
      db.exec('CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN SELECT 1; END')
    }
    runMessageSearchMigration(db)
    expect(db.prepare('SELECT content FROM messages_fts').pluck().all()).toEqual(['restored'])
    db.exec(`INSERT INTO messages VALUES ('new', 'c1', 'user', NULL, '[{"type":"text","content":"live"}]', 'complete', 1)`)
    expect(db.prepare("SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'live'").pluck().get()).toBe(1)
  })

  it('reads only schema metadata on restart with a large indexed history', () => {
    db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
      INSERT INTO messages SELECT i,'c1','user',NULL,'[{"type":"text","content":"hello"}]','complete',i FROM seq`)
    runMessageSearchMigration(db)
    expect(db.prepare("SELECT count(*) FROM messages_fts WHERE messages_fts MATCH 'hello'").pluck().get()).toBe(10000)
    const changes = db.prepare('SELECT total_changes()').pluck()
    const before = changes.get()
    db.function('json_valid', (parts: unknown) => { throw new Error(`re-read old ${typeof parts} parts`) })
    runMessageSearchMigration(db)
    expect(changes.get()).toBe(before)
  })

  it('rolls back both the triggers and index if rebuilding fails', () => {
    runMessageSearchMigration(db)
    db.exec(`DROP TRIGGER messages_fts_ai;
      INSERT INTO messages VALUES ('m1','c1','user',NULL,'[]','complete',1);
      INSERT INTO messages_fts(rowid,content) VALUES (1,'previous index')`)
    db.function('json_valid', (parts: unknown) => { throw new Error(`read failed on ${typeof parts}`) })
    expect(() => runMessageSearchMigration(db)).toThrow('read failed')
    expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name='messages_fts_ai'").get()).toBeUndefined()
    expect(db.prepare('SELECT content FROM messages_fts').pluck().all()).toEqual(['previous index'])
  })

  it('makes full-text search available through the default application connection on first use', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'agenthub-search-startup-'))
    vi.stubEnv('AGENTHUB_DATA_DIR', dir)
    vi.stubGlobal('sqlite', undefined)
    vi.resetModules()
    let connection: Database.Database | undefined
    try {
      const { searchMessages } = await import('../server/search-service')
      const { sqlite } = await import('./client')
      connection = sqlite
      expect(sqlite.name).toBe(path.join(dir, 'agenthub.db'))
      expect((await searchMessages({ query: 'hello' })).total).toBe(0)
      sqlite.exec(`INSERT INTO conversations(id,title,mode,agent_ids,created_at,updated_at)
        VALUES ('c1','Example','single','[]',1,1);
        INSERT INTO messages(id,conversation_id,role,parts,status,created_at)
        VALUES ('m1','c1','user','[{"type":"text","content":"hello world"}]','complete',1)`)
      expect((await searchMessages({ query: 'hello' })).hits.map(hit => hit.messageId)).toEqual(['m1'])
    } finally {
      connection?.close()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      vi.resetModules()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
