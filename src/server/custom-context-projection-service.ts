import { createHash } from 'node:crypto'
import { and, asc, eq, gt, lte, sql } from 'drizzle-orm'

import { db, schema } from '@/db/client'
import type {
  CustomProjectionHistorySource,
  PreparedCustomProjection,
} from '@/server/adapters/custom-context-projection'

const TTL_MS = 24 * 60 * 60 * 1000
const MAX_REQUEST_BYTES = 128 * 1024
const MAX_RUN_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const MAX_PROVENANCE_BYTES = 16 * 1024
const MAX_RUN_ROWS = 64
const MAX_TOTAL_ROWS = 2048
const projections = schema.customContextProjections

export function startCustomContextProjectionMaintenance(): void {
  const runtime = globalThis as typeof globalThis & { customProjectionMaintenance?: NodeJS.Timeout }
  if (runtime.customProjectionMaintenance) return
  const expire = () => {
    try {
      db.delete(projections).where(lte(projections.createdAt, Date.now() - TTL_MS)).run()
    } catch {
      console.warn('[custom-projections] could not remove expired request projections')
    }
  }
  expire()
  runtime.customProjectionMaintenance = setInterval(expire, 15 * 60 * 1000).unref()
}

interface ProjectionSources {
  triggerMessageId: string
  history: CustomProjectionHistorySource[]
  stableMemoryIncluded: boolean
}

export function saveCustomContextProjection(
  runId: string,
  prepared: PreparedCustomProjection,
  sources: ProjectionSources,
): void {
  const now = Date.now()
  const requestJson = JSON.stringify(prepared.parameters)
  const requestBytes = Buffer.byteLength(requestJson)
  const requestSha256 = createHash('sha256').update(requestJson).digest('hex')
  const provenance = JSON.stringify({
    ...sources,
    exchanges: prepared.exchanges,
    omittedExchangeMessageIds: prepared.omittedExchangeMessageIds,
  })
  const provenanceJson = Buffer.byteLength(provenance) <= MAX_PROVENANCE_BYTES
    ? provenance
    : JSON.stringify({ triggerMessageId: sources.triggerMessageId, omitted: 'size_limit' })

  db.transaction((tx) => {
    tx.delete(projections).where(lte(projections.createdAt, now - TTL_MS)).run()
    const totals = tx.select({
      count: sql<number>`count(*)`,
      runCount: sql<number>`coalesce(sum(case when ${projections.runId} = ${runId} then 1 else 0 end), 0)`,
      size: sql<number>`coalesce(sum(case when ${projections.bodyStatus} = 'saved' then ${projections.requestBytes} else 0 end), 0)`,
      runSize: sql<number>`coalesce(sum(case when ${projections.runId} = ${runId} and ${projections.bodyStatus} = 'saved' then ${projections.requestBytes} else 0 end), 0)`,
    }).from(projections).get()
    if (!totals || totals.count >= MAX_TOTAL_ROWS || totals.runCount >= MAX_RUN_ROWS) return

    const bodyStatus = requestBytes > MAX_REQUEST_BYTES
      ? 'size_limit'
      : totals.size + requestBytes > MAX_TOTAL_BYTES || totals.runSize + requestBytes > MAX_RUN_BYTES
        ? 'capacity'
        : 'saved'
    tx.insert(projections).values({
      runId,
      turn: prepared.turn,
      createdAt: now,
      model: prepared.parameters.model.slice(0, 256),
      state: prepared.state,
      requestBytes,
      requestSha256,
      bodyStatus,
      requestJson: bodyStatus === 'saved' ? requestJson : null,
      provenanceJson,
    }).onConflictDoNothing().run()
  })
}

export function readCustomContextProjections(conversationId: string, runId: string, turn?: number) {
  return db.transaction((tx) => {
    const run = tx.select({ id: schema.agentRuns.id }).from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.id, runId), eq(schema.agentRuns.conversationId, conversationId))).get()
    if (!run) return null

    const rows = tx.select({
      runId: projections.runId,
      turn: projections.turn,
      createdAt: projections.createdAt,
      model: projections.model,
      state: projections.state,
      requestBytes: projections.requestBytes,
      requestSha256: projections.requestSha256,
      bodyStatus: projections.bodyStatus,
      provenanceJson: projections.provenanceJson,
      ...(turn === undefined ? {} : { requestJson: projections.requestJson }),
    }).from(projections).where(and(
      eq(projections.runId, runId),
      gt(projections.createdAt, Date.now() - TTL_MS),
      turn === undefined ? undefined : eq(projections.turn, turn),
    )).orderBy(asc(projections.turn)).limit(MAX_RUN_ROWS).all()
    return rows.map(({ provenanceJson, ...row }) => ({ ...row, provenance: JSON.parse(provenanceJson) as unknown }))
  })
}
