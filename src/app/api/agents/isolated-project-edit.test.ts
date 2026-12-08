import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { canEditIsolatedProject } from '@/shared/isolated-workspace'
import type { AgentRow } from '@/db/schema'

let api: typeof import('./route')
let edits: typeof import('./[id]/route')
let client: typeof import('@/db/client')
let dir: string

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'agenthub-isolated-grant-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dir)
  ;[api, edits, client] = await Promise.all([import('./route'), import('./[id]/route'), import('@/db/client')])
})
afterAll(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllEnvs()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

function request(method: 'POST' | 'PATCH', body: object) {
  return new NextRequest('http://localhost/api/agents', { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
}
const create = (patch: object) => api.POST(request('POST', { name: 'Editor', description: 'Editor', systemPrompt: 'Edit', modelProvider: 'deepseek', modelId: 'fixture', toolNames: [], ...patch }))
const edit = (id: string, patch: object) => edits.PATCH(request('PATCH', patch), { params: Promise.resolve({ id }) })
const loaded = async (id: string): Promise<AgentRow> => {
  const { agents } = await (await api.GET()).json() as { agents: AgentRow[] }
  const agent = agents.find(agent => agent.id === id)
  if (!agent) throw new Error('Expected saved agent')
  return agent
}

it('creates and reloads an isolated editor without host tools and preserves omitted updates', async () => {
  const response = await create({ isolatedProjectEdit: true })
  expect(response.status).toBe(201)
  const { agent } = await response.json() as { agent: AgentRow }
  expect((await edit(agent.id, { description: 'Updated' })).status).toBe(200)
  const saved = await loaded(agent.id)
  expect(saved).toMatchObject({ isolatedProjectEdit: true, toolNames: [] })
  expect(canEditIsolatedProject(saved)).toBe(true)
  expect((await edit(agent.id, { adapterName: 'codex' })).status).toBe(200)
  expect(await loaded(agent.id)).toMatchObject({ isolatedProjectEdit: null, toolNames: [] })
})

it('lets an explicit denial override both old tools, and null restores inheritance', async () => {
  const response = await create({ toolNames: ['fs_write', 'bash'] })
  const { agent } = await response.json() as { agent: AgentRow }
  expect(agent.isolatedProjectEdit).toBeNull()
  expect(canEditIsolatedProject(agent)).toBe(true)
  expect((await edit(agent.id, { isolatedProjectEdit: false })).status).toBe(200)
  const denied = await loaded(agent.id)
  expect(denied.toolNames).toEqual(agent.toolNames)
  expect(canEditIsolatedProject(denied)).toBe(false)
  expect((await edit(agent.id, { isolatedProjectEdit: null })).status).toBe(200)
  expect(canEditIsolatedProject(await loaded(agent.id))).toBe(true)
})

it('rejects incorrect types and disallows isolated grants for SDK and orchestration agents', async () => {
  expect((await create({ isolatedProjectEdit: 'yes' })).status).toBe(400)
  expect((await create({ isolatedProjectEdit: true, adapterName: 'codex' })).status).toBe(400)
  expect((await edit('ag_orchestrator', { isolatedProjectEdit: true })).status).toBe(400)
  expect(canEditIsolatedProject(await loaded('ag_orchestrator'))).toBe(false)
})

it('clears a concurrent isolated grant when switching to an SDK', async () => {
  const { agent } = await (await create({})).json() as { agent: AgentRow }
  const [, switched] = await Promise.all([edit(agent.id, { isolatedProjectEdit: true }), edit(agent.id, { adapterName: 'codex' })])
  expect(switched.status).toBe(200)
  expect(await loaded(agent.id)).toMatchObject({ adapterName: 'codex', isolatedProjectEdit: null, toolNames: [] })
})
