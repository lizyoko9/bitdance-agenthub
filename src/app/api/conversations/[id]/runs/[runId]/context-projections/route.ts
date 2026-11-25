import { readCustomContextProjections } from '@/server/custom-context-projection-service'

export const runtime = 'nodejs'

export async function GET(request: Request, context: { params: Promise<{ id: string; runId: string }> }) {
  const headers = { 'Cache-Control': 'no-store' }
  const { id, runId } = await context.params
  const value = new URL(request.url).searchParams.get('turn')
  const turn = value === null ? undefined : Number(value)
  if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) {
    return Response.json({ error: 'turn must be a positive integer' }, { status: 400, headers })
  }
  const projections = readCustomContextProjections(id, runId, turn)
  if (!projections || (turn !== undefined && projections.length === 0)) {
    return Response.json({ error: 'Run or projection not found' }, { status: 404, headers })
  }
  return Response.json({ projections }, { headers })
}
