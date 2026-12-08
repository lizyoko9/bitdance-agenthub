import type Database from 'better-sqlite3'
import { createRequire } from 'node:module'

import { ensureMessageSearchIndex } from './message-search-index'

export function runMessageSearchMigration(target?: Database.Database): void {
  if (target) return ensureMessageSearchIndex(target)
  const { sqlite } = createRequire(import.meta.url)('./client') as typeof import('./client')
  ensureMessageSearchIndex(sqlite)
}

if (require.main === module) {
  runMessageSearchMigration()
  console.log('done')
}
