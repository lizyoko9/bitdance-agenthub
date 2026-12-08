/** A missing decision inherits the agent's existing editing permissions. */
export function canEditIsolatedProject(agent: {
  adapterName: string
  isOrchestrator: boolean
  toolNames: readonly string[]
  isolatedProjectEdit?: boolean | null
}): boolean {
  return agent.adapterName === 'custom' && !agent.isOrchestrator
    && (agent.isolatedProjectEdit ?? (agent.toolNames.includes('bash') && agent.toolNames.includes('fs_write')))
}

export type IsolatedChangesetStatus =
  | 'pending'
  | 'unsupported'
  | 'applied'
  | 'rejected'
  | 'conflict'
  | 'recovery_required'

export interface IsolatedChangeSummary {
  path: string
  kind: 'added' | 'modified' | 'deleted' | 'unsupported'
  oldSha256: string | null
  newSha256: string | null
  sizeBytes: number
  reason?: string
}

export interface IsolatedChangeView extends IsolatedChangeSummary {
  oldText: string | null
  newText: string | null
}

export interface IsolatedChangesetSummary {
  conversationId: string
  runId: string
  digest: string
  status: IsolatedChangesetStatus
  changes: IsolatedChangeSummary[]
  error?: string
}

export interface IsolatedChangesetView extends Omit<IsolatedChangesetSummary, 'changes'> {
  changes: IsolatedChangeView[]
}
