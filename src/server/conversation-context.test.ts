import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

let dataDir: string
let client: typeof import('@/db/client')

beforeEach(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'agenthub-conversation-context-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
  client = await import('@/db/client')
})

afterEach(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllEnvs()
  rmSync(dataDir, { force: true, recursive: true })
})

it('omits ordinary history at zero budget and preserves pinned messages and summaries', async () => {
  const { db, schema } = client
  const { buildHistoryFor } = await import('./conversation-context')
  const conversationId = 'budget-test'
  const agentId = 'agent'
  await db.insert(schema.conversations).values({
    id: conversationId, title: 'Budget test', mode: 'single', agentIds: [agentId],
    createdAt: 1, updatedAt: 1,
  })
  const first = { role: 'user', content: 'Retain this requirement.' } as const
  const recent = { role: 'user', content: 'Latest discussion.' } as const
  await db.insert(schema.messages).values([
    { id: 'first', conversationId, role: 'user', parts: [{ type: 'text', content: first.content }], status: 'complete', createdAt: 1 },
    { id: 'recent', conversationId, role: 'user', parts: [{ type: 'text', content: recent.content }], status: 'complete', createdAt: 2 },
  ])

  expect(await buildHistoryFor(agentId, conversationId)).toEqual([first, recent])
  expect(await buildHistoryFor(agentId, conversationId, { tokenBudget: 10 })).toEqual([recent])
  expect(await buildHistoryFor(agentId, conversationId, { tokenBudget: 0 })).toEqual([])

  await db.update(schema.conversations).set({ pinnedMessageIds: ['first'] })
    .where(eq(schema.conversations.id, conversationId))
  await db.insert(schema.contextSummaries).values({
    id: 'summary', conversationId, summary: 'Stored summary', coveredUntilMessageId: 'first',
    coveredUntilCreatedAt: 1, sourceMessageCount: 1, tokenEstimate: 4, createdAt: 3,
  })

  expect(await buildHistoryFor(agentId, conversationId, { tokenBudget: 0 })).toEqual([
    { role: 'user', content: '<conversation_summary covered_until_message_id="first">\nStored summary\n</conversation_summary>' },
    first,
  ])
})
