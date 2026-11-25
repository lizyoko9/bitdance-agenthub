export const STABLE_MEMORY_LIMITS = {
  labelChars: 80,
  contentChars: 800,
  bodyBytes: 16 * 1024,
  recentRevisions: 30,
  promptBytes: 4 * 1024,
} as const

export interface StableMemoryFields {
  label: string
  content: string
  sourceMessageId: string | null
  expiresAt: number | null
}

export interface StableMemoryRevision extends StableMemoryFields {
  factId: string
  revision: number
  agentId: string | null
  state: 'active' | 'retired'
  createdAt: number
}

export interface StableMemoryCatalog {
  facts: StableMemoryRevision[]
  agents: { id: string; name: string }[]
}

type RevisionTarget = { factId: string; expectedRevision: number }

export type StableMemoryAction = { confirmed: true } & (
  | ({ action: 'save'; agentId: string | null } & StableMemoryFields)
  | ({ action: 'revise' } & RevisionTarget & StableMemoryFields)
  | ({ action: 'retire' } & RevisionTarget)
)
