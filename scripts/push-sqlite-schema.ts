import Database from 'better-sqlite3'
import { generateSQLiteDrizzleJson, generateSQLiteMigration, type DrizzleSQLiteSnapshotJSON } from 'drizzle-kit/api'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

import * as schema from '../src/db/schema'

// Drizzle Kit 0.31 types its serialized snapshot through Zod 3. The application uses Zod 4.
type SchemaColumn = {
  name: string
  type: string
  primaryKey: boolean
  notNull: boolean
  default?: unknown
  generated?: unknown
  autoincrement?: boolean
}
type SchemaIndex = { name: string; columns: string[]; isUnique: boolean; where?: string }
type ForeignKey = {
  name: string
  columnsFrom: string[]
  tableTo: string
  columnsTo: string[]
  onDelete?: string
  onUpdate?: string
}
type SchemaTable = {
  columns: Record<string, SchemaColumn>
  compositePrimaryKeys: Record<string, { columns: string[] }>
  checkConstraints: Record<string, unknown>
  uniqueConstraints: Record<string, unknown>
  indexes: Record<string, SchemaIndex>
  foreignKeys: Record<string, ForeignKey>
}
type Column = { name: string; type: string; notnull: number; pk: number; dflt_value: string | null; hidden: number }
type Index = { name: string; unique: number; origin: string; partial: number }
type IndexColumn = { name: string | null; desc: number; coll: string }
type Reference = { id: number; seq: number; from: string; to: string; table: string; on_delete: string; on_update: string }

function needsMigration(object: string): never {
  throw new Error(`Schema mismatch at ${object}. Apply an explicit SQLite migration before db:push.`)
}

function defaultSql(value: unknown): string | null {
  if (value == null) return null
  const sql = String(value)
  if (/^false$/i.test(sql)) return '0'
  if (/^true$/i.test(sql)) return '1'
  return sql
}

function hasForeignKey(references: Reference[], fk: ForeignKey): boolean {
  return references.filter(row => row.seq === 0).some(first => {
    const rows = references.filter(r => r.id === first.id)
    return first.table === fk.tableTo && rows.length === fk.columnsFrom.length
      && first.on_delete.toLowerCase() === (fk.onDelete ?? 'no action').toLowerCase()
      && first.on_update.toLowerCase() === (fk.onUpdate ?? 'no action').toLowerCase()
      && rows.every((row, pos) => row.from === fk.columnsFrom[pos] && row.to === fk.columnsTo[pos])
  })
}

function matchesIndex(db: Database.Database, actual: Index, index: SchemaIndex): boolean {
  const keys = db.prepare<[string], IndexColumn>(
    'SELECT name, "desc", coll FROM pragma_index_xinfo(?) WHERE "key" = 1 ORDER BY seqno',
  ).all(actual.name)
  return Boolean(actual.unique) === index.isUnique && !actual.partial && keys.length === index.columns.length
    && keys.every((key, pos) => key.name === index.columns[pos] && !key.desc && key.coll === 'BINARY')
}

function projectedSchema(db: Database.Database, desired: DrizzleSQLiteSnapshotJSON): DrizzleSQLiteSnapshotJSON {
  const existing = structuredClone(desired)
  for (const [name, table] of Object.entries(existing.tables as Record<string, SchemaTable>)) {
    const object = db.prepare<[string], { type: string }>(
      "SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ? COLLATE NOCASE",
    ).get(name)
    if (!object) {
      delete existing.tables[name]
      continue
    }
    if (object.type !== 'table') needsMigration(name)
    const columns = db.prepare<[string], Column>('SELECT * FROM pragma_table_xinfo(?)').all(name)
    const compositeKey = Object.values(table.compositePrimaryKeys)[0]?.columns ?? []
    if (Object.keys(table.checkConstraints ?? {}).length || Object.keys(table.uniqueConstraints ?? {}).length) {
      needsMigration(`${name} table constraints`)
    }
    for (const column of Object.values(table.columns)) {
      const actual = columns.find(c => c.name === column.name)
      if (!actual) {
        delete table.columns[column.name]
        continue
      }
      const keyPosition = column.primaryKey ? 1 : compositeKey.indexOf(column.name) + 1
      // Older bootstrap tables use SQLite's nullable TEXT PRIMARY KEY spelling for application IDs.
      const legacyId = column.primaryKey && column.type === 'text' && column.name === 'id'
      if (legacyId && !actual.notnull) {
        const quotedTable = '"' + name.replaceAll('"', '""') + '"'
        if (db.prepare(`SELECT 1 FROM ${quotedTable} WHERE id IS NULL LIMIT 1`).get()) needsMigration(`${name}.id`)
      }
      if (actual.type.toLowerCase() !== column.type.toLowerCase() || actual.pk !== keyPosition
        || (!legacyId && Boolean(actual.notnull) !== column.notNull)
        || defaultSql(actual.dflt_value) !== defaultSql(column.default)
        || actual.hidden || column.generated || column.autoincrement) {
        needsMigration(`${name}.${column.name}`)
      }
    }
    const references = db.prepare<[string], Reference>(
      'SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq',
    ).all(name)
    for (const fk of Object.values(table.foreignKeys)) {
      if (fk.columnsFrom.some(col => !(col in table.columns))) {
        delete table.foreignKeys[fk.name]
        continue
      }
      if (!hasForeignKey(references, fk)) needsMigration(`${name}.${fk.name}`)
    }
    const indexes = db.prepare<[string], Index>('SELECT * FROM pragma_index_list(?)').all(name)
    for (const index of Object.values(table.indexes)) {
      if (index.where || index.columns.some(c => !(c in desired.tables[name].columns))) {
        needsMigration(`${name}.${index.name}`)
      }
      const matches = (actual: Index) => matchesIndex(db, actual, index)
      const named = indexes.find(i => i.name === index.name)
      if (named) {
        if (!matches(named)) needsMigration(`${name}.${index.name}`)
      } else if (!(index.isUnique && indexes.some(i => i.origin === 'u' && matches(i)))) {
        delete table.indexes[index.name]
      }
    }
  }
  return existing
}

export async function pushSqliteSchema(db: Database.Database, schemaExports: Record<string, unknown>) {
  const desired = await generateSQLiteDrizzleJson(schemaExports)
  if (Object.keys(desired.views ?? {}).length) needsMigration('views')
  db.exec('BEGIN IMMEDIATE')
  try {
    const existing = projectedSchema(db, desired)
    const statements = await generateSQLiteMigration(existing, desired)
    for (const sql of statements) {
      if (!/^(CREATE (?:TABLE|(?:UNIQUE )?INDEX) |ALTER TABLE `[^`]+` ADD )/.test(sql)) {
        needsMigration(sql)
      }
      try {
        db.exec(sql)
      } catch (cause) {
        throw new Error(`db:push could not apply ${sql}`, { cause })
      }
    }
    if (statements.length && (await generateSQLiteMigration(projectedSchema(db, desired), desired)).length) {
      throw new Error('db:push did not apply the entire additive schema')
    }
    const violation = db.prepare<[], { table: string; rowid: number | null; parent: string }>('PRAGMA foreign_key_check').get()
    if (violation) throw new Error(`Foreign key violation in ${violation.table}, rowid ${violation.rowid}, referencing ${violation.parent}`)
    db.exec('COMMIT')
    return statements.length
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

async function main() {
  const directory = process.env.AGENTHUB_DATA_DIR ?? path.resolve('.agenthub-data')
  mkdirSync(directory, { recursive: true })
  const db = new Database(path.join(directory, 'agenthub.db'))
  try {
    db.pragma('foreign_keys = ON')
    const count = await pushSqliteSchema(db, schema)
    process.stdout.write(`Applied ${count} schema statements.\n`)
  } finally {
    db.close()
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
