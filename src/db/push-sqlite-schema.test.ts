import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { pushSqliteSchema } from '../../scripts/push-sqlite-schema'
import { bootstrapDatabase } from './bootstrap'
import { runMessageSearchMigration } from './migrate-add-message-search'
import * as schema from './schema'

// The search migration also has a CLI default. Only the test connection may be used here.
vi.mock('./client', () => ({ sqlite: undefined }))

let sqlite: Database.Database

beforeEach(() => {
  sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
})

afterEach(() => sqlite.close())

const createConversation = `INSERT INTO conversations (id, title, mode, agent_ids, created_at, updated_at)
  VALUES ('conv', 'Saved history', 'single', '[]', 1, 2)`

it('creates the declared schema without seeding and leaves it untouched on a second push', async () => {
  await pushSqliteSchema(sqlite, schema)
  const version = sqlite.pragma('schema_version', { simple: true })
  expect(sqlite.prepare('SELECT id FROM agents').all()).toEqual([])
  expect(sqlite.pragma('index_info(idx_conv_updated)')).toMatchObject([{ name: 'updated_at' }])
  expect(sqlite.pragma('foreign_key_list(messages)')).toContainEqual(
    expect.objectContaining({ from: 'conversation_id', table: 'conversations', on_delete: 'CASCADE' }),
  )
  await pushSqliteSchema(sqlite, schema)
  expect(sqlite.pragma('schema_version', { simple: true })).toBe(version)
})

it('upgrades a startup-created database while keeping history, grants and a working search index', async () => {
  bootstrapDatabase(sqlite)
  sqlite.exec(`ALTER TABLE agents DROP COLUMN isolated_project_edit;
    DROP INDEX idx_messages_conv_created;
    UPDATE agents SET tool_names = '[]' WHERE id = 'ag_frontend'`)
  sqlite.exec(createConversation)
  const insertMessage = sqlite.prepare(`INSERT INTO messages (id, conversation_id, role, parts, status, created_at)
    VALUES (?, 'conv', 'user', ?, 'complete', 3)`)
  insertMessage.run('msg', '[{"type":"text","content":"original history"}]')
  runMessageSearchMigration(sqlite)
  const messages = sqlite.prepare('SELECT rowid, * FROM messages')
  const saved = messages.all()
  const hits = sqlite.prepare('SELECT count(*) FROM messages_fts WHERE messages_fts MATCH ?').pluck()

  await pushSqliteSchema(sqlite, schema)
  const version = sqlite.pragma('schema_version', { simple: true })
  await pushSqliteSchema(sqlite, schema)
  expect(sqlite.pragma('schema_version', { simple: true })).toBe(version)
  expect(messages.all()).toEqual(saved)
  expect(sqlite.prepare("SELECT tool_names, isolated_project_edit FROM agents WHERE id='ag_frontend'").get())
    .toEqual({ tool_names: '[]', isolated_project_edit: null })
  expect(sqlite.pragma('index_info(idx_messages_conv_created)'))
    .toMatchObject([{ name: 'conversation_id' }, { name: 'created_at' }])
  expect(sqlite.pragma('foreign_key_check')).toEqual([])
  expect(hits.get('original')).toBe(1)

  insertMessage.run('msg2', '[{"type":"text","content":"fresh message"}]')
  expect(hits.get('fresh')).toBe(1)
  sqlite.prepare("UPDATE messages SET parts=? WHERE id='msg'").run('[{"type":"text","content":"updated history"}]')
  expect(hits.get('original')).toBe(0)
  expect(hits.get('updated')).toBe(1)
  sqlite.exec("DELETE FROM conversations WHERE id='conv'")
  expect(messages.all()).toEqual([])
  expect(hits.get('updated')).toBe(0)
  expect(hits.get('fresh')).toBe(0)
})

it('leaves previous schema and rows intact when existing data violates a newly applied unique index', async () => {
  bootstrapDatabase(sqlite)
  sqlite.exec(createConversation)
  sqlite.exec(`ALTER TABLE agents DROP COLUMN isolated_project_edit;
    DROP INDEX uidx_skill_candidates_receipt;
    INSERT INTO skill_candidates (id, conversation_id, source_run_id, source_receipt_id,
      source_revision_id, evidence_digest, created_at) VALUES
      ('a', 'conv', 'run-a', 'receipt', 'revision-a', 'evidence-a', 1),
      ('b', 'conv', 'run-b', 'receipt', 'revision-b', 'evidence-b', 2)`)
  const definitions = sqlite.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name')
  const original = definitions.all()
  await expect(pushSqliteSchema(sqlite, schema)).rejects.toThrow()
  expect(definitions.all()).toEqual(original)
  expect(sqlite.prepare('SELECT id FROM skill_candidates ORDER BY id').pluck().all()).toEqual(['a', 'b'])
})

it('reports an existing index with the expected name but a different key', async () => {
  bootstrapDatabase(sqlite)
  sqlite.exec('DROP INDEX idx_conv_updated; CREATE INDEX idx_conv_updated ON conversations(created_at)')
  await expect(pushSqliteSchema(sqlite, schema)).rejects.toThrow('idx_conv_updated')
  expect(sqlite.pragma('index_info(idx_conv_updated)')).toMatchObject([{ name: 'created_at' }])
})
