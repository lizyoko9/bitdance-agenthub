import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

import { DEFAULT_CUSTOM_AGENT_TOOLS } from '@/shared/agent-builder-config'
import type { DispatchPlanItem, StreamEvent } from '@/shared/types'

const skillUrl = 'https://raw.githubusercontent.com/example/repo/main/SKILL.md'
vi.mock('./skill-fetch', () => ({
  fetchSkillFromGitHub: async () => ({
    mode: 'install', finalUrl: skillUrl,
    parsed: { name: 'dispatch-approval-example', description: 'Fixture', instruction: 'Sample instruction.' },
  }),
}))

let dir: string
let client: typeof import('@/db/client')
const fetchMock = vi.fn<typeof fetch>()

beforeAll(async () => {
  const parent = path.join(process.cwd(), '.agenthub-data')
  mkdirSync(parent, { recursive: true })
  dir = mkdtempSync(path.join(parent, 'dispatch-authorization-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', path.join(dir, 'app'))
  vi.stubGlobal('fetch', fetchMock)
  client = await import('@/db/client')
})

afterEach(() => fetchMock.mockReset())

afterAll(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

type Call = { name: string; args: object }
function response(calls: Call[]) {
  const delta = calls.length ? { tool_calls: calls.map(({ name, args }, index) => ({
    index, id: 'call-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) } : { content: 'Done' }
  const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
    choices: [{ index: 0, delta, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const filename = 'guarded.txt'
const write = { name: 'fs_write', args: { path: filename, content: 'expected' } }
const ask = { name: 'ask_user', args: { questions: [{
  question: 'Proceed?', header: 'Test', options: [{ label: 'Yes' }, { label: 'No' }],
}] } }
const bash = { name: 'bash', args: { command: 'echo chmod > ' + filename } }
const install = { name: 'install_skill', args: { url: skillUrl } }

it('narrows a preset only for a concrete project task and keeps its full grant for revalidation', async () => {
  const { createCustomAgent, updateCustomAgent } = await import('./agent-service')
  const { createConversation, setConversationApprovalMode } = await import('./conversation-service')
  const { reserveDispatchWorkspace } = await import('./dispatch-workspace')
  const { db, schema } = client
  const agent = await createCustomAgent({
    name: 'Project fixture', avatar: '🧪', description: 'Offline', capabilities: [],
    systemPrompt: 'May deploy when asked.', apiKey: 'offline-fixture',
    toolNames: [...DEFAULT_CUSTOM_AGENT_TOOLS], modelProvider: 'openai', modelId: 'fixture',
  })
  const { id } = await createConversation({
    mode: 'single', agentIds: [agent.id], boundPath: mkdtempSync(path.join(dir, 'project-')),
  })
  await setConversationApprovalMode(id, 'auto')
  const workspace = db.select().from(schema.workspaces).where(eq(schema.workspaces.conversationId, id)).get()!
  const task: DispatchPlanItem = {
    id: 'edit', agentId: agent.id, taskKind: 'code', task: 'Update the parser', targetPaths: ['src/parser.ts'],
    expectedOutputs: [{ id: 'project', type: 'project', required: true }],
  }
  const peer: DispatchPlanItem = {
    id: 'peer', agentId: agent.id, task: 'Web example', expectedOutputs: [{ id: 'demo', type: 'web_app' }],
  }
  const signal = new AbortController().signal
  const claim = (overrides: Partial<DispatchPlanItem> = {}, requestText = 'Fix both modules', approvedRevisions = '') => {
    const current = { ...task, ...overrides }
    return reserveDispatchWorkspace(current, [current, peer], workspace, signal, { requestText, approvedRevisions })
  }
  const host = async (...args: Parameters<typeof claim>) => {
    const access = await claim(...args)
    access.release?.()
    expect(access.copy).toBeUndefined()
    expect(access.copyToolNames).toBeUndefined()
  }
  const initial = process.env.AGENTHUB_ISOLATED_WORKER_IMAGE
  vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', 'configured')
  try {
    const access = await claim()
    access.release?.()
    expect(access.copy).toBeDefined()
    const narrowed = DEFAULT_CUSTOM_AGENT_TOOLS.filter(name => !name.startsWith('deploy_'))
    expect(access.copyToolNames).toEqual(narrowed)
    expect(db.select().from(schema.agents).where(eq(schema.agents.id, agent.id)).get()?.toolNames).toEqual(DEFAULT_CUSTOM_AGENT_TOOLS)
    await host({ taskKind: undefined })
    await host({ targetPaths: [] })
    await host({ targetPaths: ['.'] })
    await host({ targetPaths: ['../src'] })
    await host({ task: '修改并部署页面' })
    await host({ requiredCommands: [{ command: 'npm run publish' }] })
    await host({ acceptanceCriteria: ['Return the preview link'] })
    await host({ requiredEvidence: ['上线地址'] })
    await host({ expectedOutputs: [...task.expectedOutputs!, { id: 'demo', type: 'document', required: false }] })
    await host({ inputs: [{ fromTaskId: 'peer', outputId: 'demo' }] })
    await host({}, '修完提供预览链接')
    await host({}, 'Fix both modules', 'Then deploy the site')
    await host({ dependsOn: [peer.id] })
    vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', '')
    await host()
    vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', 'configured')
    await setConversationApprovalMode(id, 'review')
    await host()
    await setConversationApprovalMode(id, 'auto')
    expect(access.authorize()).toBe(true)
    await updateCustomAgent(agent.id, { toolNames: narrowed })
    expect(access.authorize()).toBe(false)
    await updateCustomAgent(agent.id, { toolNames: [...DEFAULT_CUSTOM_AGENT_TOOLS, 'install_skill'] })
    await host()
  } finally {
    vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', initial)
  }
})

async function dispatch(calls: Call[], revoke = true) {
  const { AgentRunner } = await import('./agent-runner')
  const { createCustomAgent, updateCustomAgent } = await import('./agent-service')
  const { createConversation } = await import('./conversation-service')
  const { reserveDispatchWorkspace } = await import('./dispatch-workspace')
  const { eventBus } = await import('./event-bus')
  const { pendingQuestions } = await import('./pending-questions')
  const { pendingWrites } = await import('./pending-writes')
  const { pendingBashCommands } = await import('./pending-bash-commands')
  const { pendingSkillInstalls } = await import('./pending-skill-installs')
  const { db, schema } = client
  const agent = await createCustomAgent({
    name: 'Guard fixture', avatar: '🧪', description: 'Offline dispatch', capabilities: [],
    systemPrompt: 'Ask before making changes.', apiKey: 'offline-fixture',
    toolNames: ['ask_user', 'fs_write', 'bash', 'install_skill'], modelProvider: 'openai', modelId: 'fixture',
  })
  const { id } = await createConversation({ mode: 'single', agentIds: [agent.id] })
  const workspace = db.select().from(schema.workspaces).where(eq(schema.workspaces.conversationId, id)).get()!
  const task = { id: 'review', agentId: agent.id, task: 'Check permission' }
  const triggerMessageId = crypto.randomUUID()
  db.insert(schema.messages).values({
    id: triggerMessageId, conversationId: id, role: 'user', status: 'complete',
    parts: [{ type: 'text', content: task.task }], createdAt: Date.now(),
  }).run()
  const parent = new AbortController()
  const access = await reserveDispatchWorkspace(task, [task], workspace, parent.signal)
  const events: StreamEvent[] = []
  const unsubscribe = eventBus.subscribe(({ event }) => { if (event.conversationId === id) events.push(event) })
  fetchMock.mockResolvedValueOnce(response(calls)).mockResolvedValueOnce(response([]))
  const { promise } = AgentRunner.run({
    agentId: agent.id, conversationId: id, triggerMessageId, dispatchWorkspace: access,
    parentRunId: crypto.randomUUID(), parentSignal: parent.signal, overridePrompt: task.task,
  })
  try {
    const waiting = await vi.waitFor(() => {
      const pending = events.find(e => e.type === 'ask_user.pending' || e.type === 'fs_write.pending'
        || e.type === 'bash_command.pending' || e.type === 'skill_install.pending')
      if (!pending) throw new Error('Expected a question or tool approval')
      return pending
    })
    if (revoke) await updateCustomAgent(agent.id, { toolNames: ['ask_user'] })
    switch (waiting.type) {
      case 'ask_user.pending':
        pendingQuestions.answer(waiting.pendingQuestion.id, { 'Proceed?': { selectedLabels: ['Yes'] } })
        break
      case 'fs_write.pending': pendingWrites.approve(waiting.pendingWrite.id); break
      case 'bash_command.pending': pendingBashCommands.approve(waiting.pendingCommand.id); break
      case 'skill_install.pending': await pendingSkillInstalls.approve(waiting.pendingInstall.id); break
    }
    const run = await promise
    const file = path.join(workspace.rootPath, filename)
    if (revoke) {
      expect(run).toMatchObject({ status: 'failed', error: expect.stringContaining('permissions changed') })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(existsSync(file)).toBe(false)
    } else {
      expect(run.status).toBe('complete')
      expect(readFileSync(file, 'utf8')).toBe(write.args.content)
    }
    return events
  } finally {
    parent.abort()
    await promise
    unsubscribe()
    access.release?.()
  }
}

it('stops the next call in the same batch when Bash is revoked during ask_user', async () => {
  const events = await dispatch([ask, bash])
  expect(events.filter(e => e.type === 'tool.call').map(e => e.toolName)).toEqual(['ask_user'])
})

it('does not send the answer to a new model turn after revocation', async () => {
  await dispatch([ask])
})

it('checks permission again after Bash approval and before spawning', async () => {
  const events = await dispatch([bash])
  expect(events).toContainEqual(expect.objectContaining({ type: 'tool.result', isError: true }))
})

it('closes a revoked file approval without writing', async () => {
  const events = await dispatch([write])
  expect(events).toContainEqual(expect.objectContaining({ type: 'fs_write.resolved', applied: false }))
})

it('closes a revoked Skill approval without installing', async () => {
  const events = await dispatch([install])
  expect(events).toContainEqual(expect.objectContaining({ type: 'skill_install.resolved', installed: false }))
  expect(client.db.select().from(client.schema.skills)
    .where(eq(client.schema.skills.name, 'dispatch-approval-example')).all()).toHaveLength(0)
})

it('still applies an approved file write if permissions are unchanged', async () => {
  const events = await dispatch([write], false)
  expect(events).toContainEqual(expect.objectContaining({ type: 'fs_write.resolved', applied: true }))
})
