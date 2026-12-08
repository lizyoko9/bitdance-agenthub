import type Database from 'better-sqlite3'

function jsonParts(column: 'new.parts' | 'm.parts'): string {
  return `json_each(CASE WHEN json_valid(${column}) AND json_type(${column}) = 'array' THEN ${column} END)`
}

const textPart = `part.type = 'object' AND json_extract(part.value, '$.type') = 'text'
  AND json_type(part.value, '$.content') = 'text'`
const joinedText = "group_concat(json_extract(part.value, '$.content'), ' ' ORDER BY part.key)"
const insertMessage = `INSERT INTO messages_fts(rowid, content)
  SELECT new.rowid, ${joinedText} FROM ${jsonParts('new.parts')} AS part
  WHERE new.status != 'streaming' AND ${textPart} HAVING count(*) > 0;`
const schema = [
  "CREATE VIRTUAL TABLE messages_fts USING fts5(content, tokenize='trigram')",
  `CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages
    WHEN new.status != 'streaming' BEGIN ${insertMessage} END`,
  `CREATE TRIGGER messages_fts_au AFTER UPDATE OF parts, status ON messages
    WHEN old.status != 'streaming' OR new.status != 'streaming' BEGIN
      DELETE FROM messages_fts WHERE rowid = old.rowid;
      ${insertMessage}
    END`,
  `CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.rowid;
  END`,
]

export function ensureMessageSearchIndex(sqlite: Database.Database): void {
  const readDefinitions = sqlite.prepare(`SELECT sql FROM sqlite_schema
    WHERE name IN ('messages_fts', 'messages_fts_ai', 'messages_fts_au', 'messages_fts_ad')`).pluck()
  const isCurrent = () => {
    const installed = new Set(readDefinitions.all())
    return schema.every(sql => installed.has(sql))
  }
  if (isCurrent()) return

  sqlite.transaction(() => {
    // Another application process may have finished the backfill while we waited for the write lock.
    if (isCurrent()) return
    sqlite.exec(`DROP TRIGGER IF EXISTS messages_fts_ai;
      DROP TRIGGER IF EXISTS messages_fts_au;
      DROP TRIGGER IF EXISTS messages_fts_ad;
      DROP TABLE IF EXISTS messages_fts;`)
    for (const statement of schema) sqlite.exec(statement)
    sqlite.exec(`INSERT INTO messages_fts(rowid, content)
      SELECT m.rowid, ${joinedText} FROM messages AS m, ${jsonParts('m.parts')} AS part
      WHERE m.status != 'streaming' AND ${textPart} GROUP BY m.rowid`)
  }).immediate()
}
