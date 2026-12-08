import type { Config } from 'drizzle-kit'
import path from 'node:path'

export default {
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'sqlite',
  dbCredentials: {
    url: path.join(process.env.AGENTHUB_DATA_DIR ?? '.agenthub-data', 'agenthub.db'),
  },
  verbose: true,
  strict: true,
} satisfies Config
