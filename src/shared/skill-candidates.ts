import type { SkillDraftInput } from './skill-validation'

export type SkillCandidateDraft = Pick<SkillDraftInput, 'name' | 'description' | 'category' | 'instruction'>

export interface SkillCandidateSource {
  runId: string
  receiptId: string
  deliveryRevisionId: string
  title: string
  finishedAt: number
}

export interface SkillCandidateRevision {
  revision: number
  draft: SkillCandidateDraft
  createdAt: number
  skillId: string | null
  publishedAt: number | null
  retiredAt: number | null
}

export interface SkillCandidateView {
  id: string
  runId: string
  receiptId: string
  deliveryRevisionId: string
  evidenceDigest: string
  createdAt: number
  revisions: SkillCandidateRevision[]
}

export interface SkillCandidateCatalog {
  sources: SkillCandidateSource[]
  candidates: SkillCandidateView[]
}

export type SkillCandidateRequest =
  | { action: 'create'; runId: string }
  | { action: 'revise'; candidateId: string; expectedRevision: number; draft: SkillCandidateDraft }
  | { action: 'publish'; candidateId: string; expectedRevision: number; reviewed: true }
  | { action: 'retire'; candidateId: string; revision: number }
