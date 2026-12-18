import { resolvePlan } from './plan'

// Production-only actions must fail closed if a future fixture tries to invoke one.
function unavailable(): never {
  throw new Error('演示环境无法访问本地服务')
}
export const deployConversationArtifact = unavailable
export const fetchArtifact = unavailable
export const artifactPreviewPath = unavailable
export const attachmentDownloadUrl = unavailable

// Use CodeBlock's plain text fallback instead of downloading grammar bundles.
export const normalizeLang = () => 'text'
export const highlightToHtml = async () => null

// Vite routes the production card's decisions into the in-memory replay.
export async function approvePendingDispatchPlan(conversationId: string, planId: string) {
  resolvePlan(conversationId, planId, 'approve')
}

export async function rejectPendingDispatchPlan(conversationId: string, planId: string) {
  resolvePlan(conversationId, planId, 'reject')
}
