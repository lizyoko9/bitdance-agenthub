import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { IsolatedChangesetView } from '@/shared/isolated-workspace'

const changesets = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), decide: vi.fn(), publish: vi.fn() }))
vi.mock('@/server/isolated-changeset', () => ({
  listIsolatedChangesets: changesets.list, getIsolatedChangeset: changesets.get, decideIsolatedChangeset: changesets.decide,
}))
vi.mock('@/server/isolated-workspace-session', () => ({
  getIsolatedProjectArtifactId: (runId: string) => `art_isolated_${runId}`,
  publishIsolatedProjectArtifact: changesets.publish,
}))

let dataDir: string
let client: typeof import('@/db/client')
let route: typeof import('./route')
const digest = 'a'.repeat(64)

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'agenthub-isolated-review-route-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
  ;[client, route] = await Promise.all([import('@/db/client'), import('./route')])
})

beforeEach(() => vi.resetAllMocks())

afterAll(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllEnvs()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

function fixture(id: string) {
  const { db, schema } = client
  const agentId = `agent-${id}`
  const runId = `run-${id}`
  const triggerId = `msg-${id}`
  const createdAt = 10
  db.insert(schema.agents).values({ id: agentId, name: id, avatar: '', description: '', capabilities: [],
    systemPrompt: '', adapterName: 'custom', toolNames: ['fs_write', 'bash'], createdAt }).run()
  db.insert(schema.conversations).values({ id, title: id, mode: 'single', agentIds: [agentId], createdAt, updatedAt: createdAt }).run()
  db.insert(schema.workspaces).values({ id: `workspace-${id}`, conversationId: id, mode: 'local',
    rootPath: dataDir, boundPath: dataDir, createdAt }).run()
  db.insert(schema.messages).values({ id: triggerId, conversationId: id, role: 'user', status: 'complete',
    parts: [{ type: 'text', content: 'Edit note' }], createdAt,
    isolatedWorkspaceBinding: { workspaceId: `workspace-${id}`, rootPath: dataDir, device: '1', inode: '2' } }).run()
  db.insert(schema.agentRuns).values({ id: runId, conversationId: id, agentId, triggerMessageId: triggerId,
    startedAt: createdAt, finishedAt: createdAt + 1, status: 'complete' }).run()
  const review: IsolatedChangesetView = { conversationId: id, runId, digest, status: 'pending', changes: [{
    path: 'note.md', kind: 'modified', oldText: null, newText: null, oldSha256: 'b'.repeat(64),
    newSha256: 'c'.repeat(64), sizeBytes: 3,
  }] }
  return { review, triggerId, ctx: { params: Promise.resolve({ id }) }, url: `http://localhost/api/conversations/${id}/isolated-workspace` }
}

function decision(url: string, reviewId: string, options: { body?: object; headers?: HeadersInit } = {}) {
  return new Request(url, { method: 'POST', headers: options.headers ?? { 'content-type': 'application/json' },
    body: JSON.stringify({ reviewId, digest, action: 'apply', ...options.body }) })
}

describe('isolated changeset review route', () => {
  it('requires same-origin bounded JSON and an exact digest before asking the service to apply', async () => {
    const { ctx, url, review } = fixture('request-guard')
    changesets.get.mockResolvedValue(review)
    const cases = [
      [decision(url, review.runId, { headers: { 'content-type': 'application/json', origin: 'https://elsewhere.invalid' } }), 403],
      [decision(url, review.runId, { headers: { 'content-type': 'text/plain' } }), 415],
      [decision(url, review.runId, { body: { sourcePath: 'x'.repeat(1024) } }), 400],
      [decision(url, review.runId, { body: { sourcePath: '/tmp' } }), 400],
      [decision(url, review.runId, { body: { digest: 'd'.repeat(64) } }), 409],
    ] as const
    for (const [request, status] of cases) expect((await route.POST(request, ctx)).status).toBe(status)
    expect(changesets.decide).not.toHaveBeenCalled()
    expect(changesets.publish).not.toHaveBeenCalled()
  })

  it('exposes only the exact complete, still-bound run and its selected frozen file', async () => {
    const { ctx, url, review, triggerId } = fixture('read-scope')
    const other = fixture('other-scope')
    changesets.list.mockResolvedValue([review, other.review])
    changesets.get.mockResolvedValue({ ...review, changes: [{ ...review.changes[0], oldText: 'Before', newText: 'After' }] })
    const list = await route.GET(new Request(url), ctx)
    expect(list.headers.get('cache-control')).toBe('no-store')
    expect(await list.json()).toEqual({ reviews: [review], publicationPendingRunIds: [] })
    const scoped = await route.GET(new Request(`${url}?reviewId=${review.runId}&path=note.md`), ctx)
    expect(await scoped.json()).toMatchObject({ review: { changes: [{ path: 'note.md', oldText: 'Before', newText: 'After' }] } })
    expect(changesets.get).toHaveBeenCalledWith(review.conversationId, review.runId, 'note.md')
    expect((await route.GET(new Request(`${url}?reviewId=${other.review.runId}`), ctx)).status).toBe(404)

    client.db.delete(client.schema.messages).where(eq(client.schema.messages.id, triggerId)).run()
    expect((await route.POST(decision(url, review.runId), ctx)).status).toBe(404)
    expect(await (await route.GET(new Request(url), ctx)).json()).toEqual({ reviews: [], publicationPendingRunIds: [] })
    expect(changesets.decide).not.toHaveBeenCalled()
  })

  it('rechecks authorization under the apply lock and returns recovery or conflict as retained status', async () => {
    const { ctx, url, review, triggerId } = fixture('authorization-race')
    changesets.get.mockResolvedValue(review)
    changesets.decide.mockImplementation(({ authorize }: { authorize: () => boolean }) => {
      expect(authorize()).toBe(true)
      client.db.delete(client.schema.messages).where(eq(client.schema.messages.id, triggerId)).run()
      expect(authorize()).toBe(false)
      return { ...review, status: 'recovery_required' }
    })
    const response = await route.POST(decision(url, review.runId), ctx)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ review: { status: 'recovery_required' } })
    expect(changesets.publish).not.toHaveBeenCalled()
  })

  it('publishes the artifact only when application is verified and keeps an applied state through publication errors', async () => {
    const { ctx, url, review } = fixture('publish')
    changesets.get.mockResolvedValue(review)
    changesets.decide.mockResolvedValueOnce({ ...review, status: 'conflict' }).mockResolvedValue({ ...review, status: 'applied' })
    changesets.publish.mockRejectedValueOnce(new Error('Transient failure')).mockResolvedValue('artifact-id')
    expect((await route.POST(decision(url, review.runId), ctx)).status).toBe(409)
    expect(changesets.publish).not.toHaveBeenCalled()
    const first = await route.POST(decision(url, review.runId), ctx)
    expect(await first.json()).toMatchObject({ review: { status: 'applied' }, publicationPending: true })
    const retry = await route.POST(decision(url, review.runId), ctx)
    expect(await retry.json()).toEqual({ review: { ...review, status: 'applied' } })
    expect(changesets.publish).toHaveBeenLastCalledWith(review.conversationId, review.runId)
  })

  it('refuses applying a pending diff after the agent loses write access but still accepts rejection', async () => {
    const { ctx, url, review } = fixture('revoked-grant')
    changesets.get.mockResolvedValue(review)
    const revoke = () => client.db.update(client.schema.agents).set({ toolNames: ['fs_read', 'bash'] })
      .where(eq(client.schema.agents.id, 'agent-revoked-grant')).run()
    changesets.decide.mockImplementationOnce(({ authorize }: { authorize: () => boolean }) => {
      expect(authorize()).toBe(true)
      revoke()
      expect(authorize()).toBe(false)
      return review
    })
    expect((await route.POST(decision(url, review.runId), ctx)).status).toBe(409)
    expect((await route.POST(decision(url, review.runId), ctx)).status).toBe(403)
    changesets.decide.mockImplementationOnce(({ authorize }: { authorize: () => boolean }) => {
      expect(authorize()).toBe(true)
      return { ...review, status: 'rejected' }
    })
    expect((await route.POST(decision(url, review.runId, { body: { action: 'reject' } }), ctx)).status).toBe(200)
  })

  it('reads the isolated-only grant again at the apply boundary', async () => {
    const { ctx, url, review } = fixture('isolated-only-grant')
    const { db, schema } = client
    const id = eq(schema.agents.id, 'agent-isolated-only-grant')
    db.update(schema.agents).set({ toolNames: [], isolatedProjectEdit: true }).where(id).run()
    changesets.get.mockResolvedValue(review)
    changesets.decide.mockImplementationOnce(({ authorize }: { authorize: () => boolean }) => {
      expect(authorize()).toBe(true)
      db.update(schema.agents).set({ isolatedProjectEdit: false }).where(id).run()
      expect(authorize()).toBe(false)
      return review
    })
    expect((await route.POST(decision(url, review.runId), ctx)).status).toBe(409)
    expect((await route.POST(decision(url, review.runId), ctx)).status).toBe(403)
  })

  it('recovers publication status on read after reload without publishing anything', async () => {
    const { ctx, url, review } = fixture('publication-state')
    const applied = { ...review, status: 'applied' }
    changesets.list.mockResolvedValue([applied])
    expect(await (await route.GET(new Request(url), ctx)).json()).toEqual({
      reviews: [applied], publicationPendingRunIds: [review.runId],
    })
    const { db, schema } = client
    const agentId = `agent-${review.conversationId}`
    db.insert(schema.artifacts).values({ id: `art_isolated_${review.runId}`, conversationId: review.conversationId,
      type: 'project', title: 'Published changes', version: 1, createdByAgentId: agentId, createdAt: 10,
      content: { type: 'project', files: [{ path: 'note.md', sizeBytes: 3 }], agentId } }).run()
    expect(await (await route.GET(new Request(url), ctx)).json()).toEqual({ reviews: [applied], publicationPendingRunIds: [] })
    expect(changesets.publish).not.toHaveBeenCalled()
  })
})
