import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

import { AGENT_TOOL_PRESETS, DEFAULT_CUSTOM_SYSTEM_PROMPT } from '@/shared/agent-builder-config'
import type { DispatchPlanItem, StreamEvent } from '@/shared/types'

import { CODE_TASK_RUNNABLE_ACCEPTANCE_CRITERION } from './dispatch-plan'
import type { IsolatedWorker } from './isolated-worker'

let dir: string
let client: typeof import('@/db/client')
let conversations: typeof import('./conversation-service')
let agents: typeof import('./agent-service')
let pending: typeof import('./pending-dispatch-plans').pendingDispatchPlans
let events: typeof import('./event-bus').eventBus
let worker: typeof import('./isolated-worker')
let guard: typeof import('./dispatch-workspace')
const image = process.env.AGENTHUB_TEST_ISOLATED_WORKER_IMAGE
const fetchMock = vi.fn<typeof fetch>()

beforeAll(async () => {
  const parent = path.join(process.cwd(), '.agenthub-data')
  mkdirSync(parent, { recursive: true })
  dir = mkdtempSync(path.join(parent, 'dispatch-guard-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', path.join(dir, 'app'))
  vi.stubGlobal('fetch', fetchMock)
  ;[client, conversations, agents, { pendingDispatchPlans: pending }, { eventBus: events }, worker, guard] = await Promise.all([
    import('@/db/client'), import('./conversation-service'), import('./agent-service'), import('./pending-dispatch-plans'),
    import('./event-bus'), import('./isolated-worker'), import('./dispatch-workspace'),
  ])
})

afterEach(() => {
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

afterAll(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it('reserves overlapping projects fairly and removes an aborted waiter without blocking other projects', async () => {
  const stop = new AbortController()
  const signal = new AbortController().signal
  const copy = { root: dir, isolated: true }
  const first = await guard.reserveDispatchWriter(copy, signal)
  const second = await guard.reserveDispatchWriter(copy, signal)
  const pending = guard.reserveDispatchWriter({ root: path.join(dir, 'child'), isolated: false }, stop.signal)
  const granted = vi.fn()
  const late = guard.reserveDispatchWriter({ ...copy }, signal).then(release => { granted(); release() })
  const other = await guard.reserveDispatchWriter({ root: dir + '-other', isolated: false }, signal)
  other()
  first()
  expect(granted).not.toHaveBeenCalled()
  stop.abort()
  await expect(pending).rejects.toThrow()
  await late
  expect(granted).toHaveBeenCalledOnce()
  second()
})

const writerTools = (name: string) => [...AGENT_TOOL_PRESETS.find(preset =>
  preset.id === (name === 'left' ? 'local-code' : 'all-purpose'))!.tools]

async function group(presets = false) {
  const source = mkdtempSync(path.join(dir, 'project-'))
  const target = path.join(source, 'sample.txt')
  writeFileSync(target, 'original')
  const create = (name: string, toolNames: string[]) => agents.createCustomAgent({
    name, toolNames, avatar: '🔬', description: 'Offline fixture', capabilities: [],
    systemPrompt: presets ? DEFAULT_CUSTOM_SYSTEM_PROMPT : 'Test in the workspace.',
    modelProvider: 'openai', modelId: name, skillIds: [], apiKey: 'offline-fixture',
  })
  const planner = await create('planner', ['plan_tasks'])
  const left = await create('left', presets ? writerTools('left') : ['bash', 'fs_write'])
  const right = await create('right', presets ? writerTools('right') : ['bash', 'fs_write'])
  const observer = await create('observer', ['fs_read'])
  await client.db.update(client.schema.agents).set({ isOrchestrator: true }).where(eq(client.schema.agents.id, planner.id))
  const { id } = await conversations.createConversation({
    mode: 'group', agentIds: [planner.id, left.id, right.id, observer.id], boundPath: source,
  })
  const workspace = await client.db.query.workspaces.findFirst({ where: eq(client.schema.workspaces.conversationId, id) })
  if (!workspace) throw new Error('Missing fixture workspace')
  const tasks: DispatchPlanItem[] = [left, right, observer].map(agent => ({
    id: agent.name, agentId: agent.id, taskKind: 'analysis', task: 'Inventory ' + agent.name,
  }))
  return { id, source, target, workspace, tasks }
}

it('keeps review-mode host writers exclusive while independent readers can proceed', async () => {
  vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', 'configured')
  const { workspace, tasks } = await group()
  const signal = new AbortController().signal
  const claim = (index: number) => guard.reserveDispatchWorkspace(tasks[index], tasks, workspace, signal)
  const a = await claim(0)
  const admitted = vi.fn()
  const b = claim(1).then(value => { admitted(); return value })
  const reader = await claim(2)
  expect(a.copy).toBeUndefined()
  expect(reader.release).toBeUndefined()
  expect(admitted).not.toHaveBeenCalled()
  a.release!()
  const next = await b
  expect(next.copy).toBeUndefined()
  next.release!()
})

it('keeps unportable workspace tools on the serialized host path', async () => {
  vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', 'configured')
  const { id, tasks, workspace } = await group()
  await conversations.setConversationApprovalMode(id, 'auto')
  const table = client.schema.agents
  await client.db.update(table).set({ toolNames: ['bash', 'fs_write', 'deploy_workspace'] }).where(eq(table.id, tasks[0].agentId))
  const signal = new AbortController().signal
  const host = await guard.reserveDispatchWorkspace(tasks[0], tasks, workspace, signal)
  const started = vi.fn()
  const pending = guard.reserveDispatchWorkspace(tasks[1], tasks, workspace, signal).then(value => { started(); return value })
  await Promise.resolve()
  expect(host.copy).toBeUndefined()
  expect(started).not.toHaveBeenCalled()
  host.release!()
  const copy = await pending
  expect(copy.copy).toBeDefined()
  copy.release!()
})

it('rejects an unapproved command and refuses to apply if auto-write is revoked', async () => {
  vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', 'configured')
  const { id, tasks, workspace, target } = await group()
  await conversations.setConversationApprovalMode(id, 'auto')
  const { pendingBashCommands } = await import('./pending-bash-commands')
  const signal = new AbortController().signal
  const workerStub = { execute: vi.fn(), seal: vi.fn(), close: vi.fn() }
  vi.spyOn(worker, 'startIsolatedWorker').mockResolvedValue(workerStub)
  const access = await guard.reserveDispatchWorkspace(tasks[0], tasks, workspace, signal)
  try {
    const copy = access.copy!
    await copy.start(signal)
    const result = copy.execute('test', 'bash', { command: 'npm install' }, signal)
    const [approval] = pendingBashCommands.listByConversation(id)
    expect(approval.cwd).toBe('/workspace')
    pendingBashCommands.reject(approval.id)
    await expect(result).resolves.toMatchObject({ ok: false, error: expect.stringContaining('rejected') })
    expect(workerStub.execute).not.toHaveBeenCalled()
    await conversations.setConversationApprovalMode(id, 'review')
    await expect(copy.apply('test', signal, tasks[0])).rejects.toThrow('permissions changed')
    expect(workerStub.seal).not.toHaveBeenCalled()
    expect(readFileSync(target, 'utf8')).toBe('original')
  } finally {
    await access.copy?.close()
    access.release!()
  }
})

function response(name?: string, args?: object) {
  const delta = name ? { tool_calls: [{ index: 0, id: 'fixture-' + name, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] } : { content: 'Completed.' }
  const chunk = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
    choices: [{ index: 0, delta, finish_reason: name ? 'tool_calls' : 'stop' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

type Scenario = 'conflict' | 'retry' | 'misreported' | 'restored' | 'empty' | 'verification-log' | 'presets' | 'preview'

// The local v2 worker's bundled Node runtime is outside the default shell PATH.
const moduleTest = (name: string) => `PATH=/installed-agent/node/bin:$PATH npm_config_offline=true npm test -- ${name}`
const moduleSource = (name: string) => `module.exports = '${name}'\n`

async function dispatch(imageId: string, scenario: Scenario = 'conflict') {
  vi.stubEnv('AGENTHUB_ISOLATED_WORKER_IMAGE', imageId)
  const presets = scenario === 'presets' || scenario === 'preview'
  const { id, source, target, tasks } = await group(presets)
  await conversations.setConversationApprovalMode(id, 'auto')
  tasks[0].requiredCommands = [{ command: 'test "$(cat sample.txt)" = left' }]
  if (presets) {
    writeFileSync(path.join(source, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }))
    writeFileSync(path.join(source, 'check.cjs'),
      "const name = process.argv[2]\nrequire('node:assert/strict').equal(require('./' + name + '.cjs'), name)\n")
    for (const task of tasks.slice(0, 2)) {
      const file = task.id + '.cjs'
      task.taskKind = 'code'
      task.task = `Create only ${file}, a CommonJS module exporting "${task.id}".`
      task.targetPaths = [file]
      task.expectedWorkspaceChanges = [`Add ${file}`]
      task.expectedOutputs = [{ type: 'project', id: 'project', required: true }]
      task.requiredCommands = scenario === 'preview' ? [] : [{ command: moduleTest(task.id) }]
    }
  } else if (scenario !== 'conflict' && scenario !== 'retry') {
    tasks[1].expectedOutputs = [{ type: 'project', id: 'output', required: true }]
    if (scenario !== 'empty') tasks[1].targetPaths = ['sample.txt']
  }
  tasks[2].dependsOn = ['left', 'right']
  const observed: StreamEvent[] = []
  const script = new Map<string, number>()
  let ready!: () => void
  const copiesStarted = new Promise<void>(resolve => { ready = resolve })
  fetchMock.mockImplementation(async (_, init) => {
    const data = JSON.parse(String(init?.body))
    const turn = script.get(data.model) ?? 0
    script.set(data.model, turn + 1)
    if (data.model === 'planner') return !turn ? response('plan_tasks', { reasoning: 'Observe', tasks }) : response()
    if (scenario === 'preview') {
      return turn ? response() : response('report_task_result', { status: 'blocked', summary: 'Stop before publishing' })
    }
    if (imageId && !turn && (data.model === 'left' || data.model === 'right')) {
      if (script.has('left') && script.has('right')) ready()
      await copiesStarted
    }
    if (scenario === 'presets' && data.model !== 'observer') {
      const file = data.model + '.cjs'
      const command = moduleTest(data.model)
      if (!turn) return response('fs_write', { path: file, content: moduleSource(data.model) })
      if (turn === 1) return response('bash', { command })
      if (turn !== 2) return response()
      const { exitCode, output } = JSON.parse(data.messages.at(-1).content)
      return response('report_task_result', {
        status: exitCode === 0 ? 'complete' : 'failed', summary: file,
        filesChanged: [{ path: file, action: 'created' }], commandsRun: [{ command, exitCode }],
        acceptanceResults: [{ criterion: CODE_TASK_RUNNABLE_ACCEPTANCE_CRITERION, passed: exitCode === 0,
          evidence: `${command} exited ${exitCode} ${output ?? ''}` }],
      })
    }
    if (!turn && data.model === 'left') return response('bash', { command: 'printf left > sample.txt' })
    if (!turn && data.model === 'right') {
      const other = scenario === 'retry' || scenario === 'misreported'
      return response('fs_write', { path: other ? 'other.txt' : 'sample.txt', content: 'right' })
    }
    if (turn === 1 || (data.model === 'observer' && !turn) || (scenario === 'retry' && turn === 3 && data.model === 'left')) {
      const filesChanged = data.model === 'right' && (scenario === 'misreported' || scenario === 'verification-log')
        ? [{ path: '/workspace/sample.txt', action: scenario === 'misreported' ? 'modified' : 'verified' }]
        : undefined
      return response('report_task_result', { status: 'complete', summary: 'Observed', filesChanged })
    }
    return response()
  })
  const unsubscribe = events.subscribe(({ event }) => {
    if (event.conversationId !== id) return
    observed.push(event)
    if (event.type === 'dispatch.plan.pending') setImmediate(() => pending.approve(event.pendingPlan.id))
  })
  const content = scenario === 'preview' ? '完成两份模块并提供部署预览链接。'
    : presets ? 'Create left.cjs and right.cjs and test each module.' : 'Coordinate observations.'
  const sent = await conversations.sendMessage({ conversationId: id, content })
  try {
    await vi.waitFor(() => {
      expect(observed.find(event => event.type === 'run.end' && event.runId === sent.runIds[0])).toBeDefined()
    }, { timeout: 20_000, interval: 20 })
    const ends = observed.filter(event => event.type === 'dispatch.end')
    return { target, script, ends, observed, parentRunId: sent.runIds[0], tasks }
  } finally {
    ready()
    unsubscribe()
    await conversations.abortRun(sent.runIds[0])
  }
}

it('serializes Bash and file writes if no image is configured', async () => {
  const { observed, ends } = await dispatch('')
  expect(ends.map(e => e.status)).toEqual(['complete', 'complete', 'complete'])
  expect(observed.filter(e => e.type === 'dispatch.start' || e.type === 'dispatch.end').map(e => e.type))
    .toEqual(['dispatch.start', 'dispatch.end', 'dispatch.start', 'dispatch.end', 'dispatch.start', 'dispatch.end'])
})

it('does not reroute unavailable workers to host tools, or release their dependants', async () => {
  const start = vi.spyOn(worker, 'startIsolatedWorker').mockRejectedValue(new Error('Offline unavailable'))
  const { target, script, ends } = await dispatch('configured')
  expect(start).toHaveBeenCalledTimes(2)
  expect([...script.keys()]).toEqual(['planner'])
  expect(ends.map(e => e.status).sort()).toEqual(['failed', 'failed', 'skipped'])
  expect(readFileSync(target, 'utf8')).toBe('original')
})

function assertConflict({ target, ends }: Awaited<ReturnType<typeof dispatch>>) {
  expect(ends.map(event => event.status).sort(), JSON.stringify(ends)).toEqual(['complete', 'failed', 'skipped'])
  expect(ends.find(event => event.status === 'failed')?.error).toContain('conflict')
  const applied = ends.find(event => event.status === 'complete')!
  expect(readFileSync(target, 'utf8')).toBe(applied.taskId)
}

function simulateCopies(scenario: Scenario = 'conflict') {
  const close = vi.fn(async () => {})
  const run = vi.fn()
  let checks = 0
  const start = vi.spyOn(worker, 'startIsolatedWorker').mockImplementation(async source => {
    const files = source.map(file => ({ ...file }))
    const file = files.find(entry => entry.path === 'sample.txt')!
    const instance: IsolatedWorker = {
      close,
      async seal() {
        if (file.bytes.toString() === 'right' && ['restored', 'empty', 'verification-log'].includes(scenario)) {
          file.bytes = Buffer.from('original')
          if (scenario !== 'empty') files.push({ ...file, path: 'checks.log', bytes: Buffer.from('passed') })
        }
        return { files }
      },
      async execute(name, args) {
        run(name, args)
        if (name === 'fs_write') {
          const { path, content } = args as { path: string; content: string }
          const written = { ...file, path, bytes: Buffer.from(content) }
          if (file.path === path) Object.assign(file, written)
          else files.push(written)
          return { ok: true, value: { absolutePath: '/workspace/' + path } }
        }
        const { command } = args as { command: string }
        if (command.startsWith('printf')) file.bytes = Buffer.from('left')
        const fail = command.startsWith('test ') && (file.bytes.toString() !== 'left' || (scenario === 'retry' && ++checks === 1))
        return { ok: true, value: { cwd: '/workspace', command, exitCode: fail ? 1 : 0, timedOut: false } }
      },
    }
    return instance
  })
  return { run, close, start }
}

it('keeps draft changes across a failed verification, then applies both disjoint changes', async () => {
  const { start, close, run } = simulateCopies('retry')
  const result = await dispatch('configured', 'retry')
  expect(result.ends.map(e => e.status)).toEqual(['complete', 'complete', 'complete'])
  expect(start).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledTimes(2)
  expect(run.mock.calls.filter(([, args]) => args.command?.startsWith('test '))).toHaveLength(2)
  expect(readFileSync(result.target, 'utf8')).toBe('left')
  expect(readFileSync(path.join(path.dirname(result.target), 'other.txt'), 'utf8')).toBe('right')
  const { dispatchAttempts } = client.schema
  const attempts = client.db.select().from(dispatchAttempts).where(eq(dispatchAttempts.parentRunId, result.parentRunId))
    .orderBy(dispatchAttempts.attempt).all().filter(row => row.taskId === 'left')
  expect(attempts).toMatchObject([
    { modelId: 'left', round: 1, attempt: 1, status: 'failed', commandChecks: ['failed'] },
    { modelId: 'left', round: 1, attempt: 2, status: 'complete', commandChecks: ['succeeded'] },
  ])
  expect(attempts[0].id).not.toBe(attempts[1].id)
})

it.each([
  ['misreported', 'does not confirm reported modified'],
  ['restored', 'missing target path'],
  ['empty', 'missing required project output'],
  ['verification-log', 'missing required project output'],
] as const)('refuses %s before applying unrelated files or publishing a project', async (scenario, reason) => {
  simulateCopies(scenario)
  const { target, ends, observed } = await dispatch('configured', scenario)
  expect(ends.map(event => event.status).sort()).toEqual(['complete', 'failed', 'skipped'])
  expect(ends.find(event => event.taskId === 'right')?.error).toContain(reason)
  expect(readdirSync(path.dirname(target))).toEqual(['sample.txt'])
  expect(readFileSync(target, 'utf8')).toBe('left')
  expect(observed.filter(event => event.type === 'artifact.create')).toHaveLength(1)
})

it('guards the real merge and project publication against a second stale copy', async () => {
  const { close, run } = simulateCopies()
  const result = await dispatch('configured')
  assertConflict(result)
  expect(close).toHaveBeenCalledTimes(2)
  expect(run).toHaveBeenCalledWith('bash', expect.objectContaining({ command: 'test "$(cat sample.txt)" = left' }))
  expect(result.observed.filter(event => event.type === 'artifact.create')).toHaveLength(1)
})

it.skipIf(!image)('detects the same conflict with two offline containers and real shell verification', async () => {
  assertConflict(await dispatch(image!))
}, 30_000)

it('keeps deployment on serialized writers when only the original request asks for a preview', async () => {
  const start = vi.spyOn(worker, 'startIsolatedWorker').mockRejectedValue(new Error('Unexpected worker'))
  const result = await dispatch('configured', 'preview')
  expect(start).not.toHaveBeenCalled()
  const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  const prompt = requests[0].messages[0].content
  expect(prompt.match(/## 本地 workspace 规划规则/g)).toHaveLength(1)
  expect(prompt).not.toContain('这类本地代码任务不要声明 expectedOutputs')
  for (const name of ['left', 'right']) {
    const request = requests.find(r => r.model === name)
    const tools = request.tools.map((tool: { function: { name: string } }) => tool.function.name)
    expect(tools).toEqual(expect.arrayContaining(writerTools(name)))
  }
  expect(result.observed.filter(e => e.type === 'dispatch.start' || (e.type === 'dispatch.end' && e.status !== 'skipped'))
    .map(e => e.type)).toEqual(['dispatch.start', 'dispatch.end', 'dispatch.start', 'dispatch.end'])
})

it.each(image ? ['mock', 'docker'] : ['mock'])('runs local-code and all-purpose in parallel without exposing deployment (%s)', async mode => {
  const start = mode === 'mock' ? simulateCopies().start : vi.spyOn(worker, 'startIsolatedWorker')
  const result = await dispatch(mode === 'mock' ? 'configured' : image!, 'presets')
  expect(start).toHaveBeenCalledTimes(2)
  expect(result.ends.map(event => event.status), JSON.stringify(result.ends)).toEqual(['complete', 'complete', 'complete'])
  const { dispatchAttempts } = client.schema
  const attempts = client.db.select().from(dispatchAttempts).where(eq(dispatchAttempts.parentRunId, result.parentRunId)).all()
  const requests = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    .filter(request => ['left', 'right'].includes(request.model))
  // The response barrier above cannot open until both writers have sent their first request.
  expect(requests.slice(0, 2).map(request => request.model).sort()).toEqual(['left', 'right'])
  for (const task of result.tasks.slice(0, 2)) {
    expect(attempts.filter(row => row.taskId === task.id)).toMatchObject([{ status: 'complete', commandChecks: ['succeeded'] }])
    const original = writerTools(task.id)
    const calls = requests.filter(request => request.model === task.id)
    expect(calls).toHaveLength(4)
    expect(calls[0].messages.at(-1).content).toContain('use its exact text as a label')
    expect(calls[3].messages.at(-1).content).toContain('Report received')
    for (const call of calls) {
      const tools = call.tools.map((tool: { function: { name: string } }) => tool.function.name)
      expect(tools).toEqual(expect.arrayContaining([...original.filter(tool => !tool.startsWith('deploy_')), 'report_task_result']))
      expect(tools).not.toContain('deploy_workspace')
      expect(tools).not.toContain('deploy_artifact')
    }
    const agent = client.db.select().from(client.schema.agents).where(eq(client.schema.agents.id, task.agentId)).get()
    expect(agent?.toolNames).toEqual(original)
    expect(readFileSync(path.join(path.dirname(result.target), task.id + '.cjs'), 'utf8')).toBe(moduleSource(task.id))
  }
  expect(result.observed.filter(event => event.type === 'artifact.create' && event.artifact.type === 'project')).toHaveLength(2)
}, 30_000)
