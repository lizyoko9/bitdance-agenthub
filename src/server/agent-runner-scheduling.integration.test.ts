import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DispatchPlanItem, StreamEvent } from '@/shared/types'

import type { AdapterInput, AgentPlatformAdapter } from './adapters/types'
import { newMessageId } from './ids'

const registry = vi.hoisted(() => ({ adapter: undefined as AgentPlatformAdapter | undefined }))
vi.mock('./adapters/registry', () => ({ agentRegistry: { getAdapter: () => {
  if (!registry.adapter) throw new Error('Scheduling fixture adapter is not configured')
  return registry.adapter
} } }))

let client: typeof import('@/db/client')
let conversations: typeof import('./conversation-service')
let agents: typeof import('./agent-service')
let eventBus: typeof import('./event-bus').eventBus
let pending: typeof import('./pending-dispatch-plans').pendingDispatchPlans
let tools: typeof import('./tools/registry').toolRegistry
let writes: typeof import('./dispatch-file-writes')
let evidence: typeof import('./dispatch-run-evidence')
let dataDir: string
let adapter: ControlledAdapter
const scenarios: Scenario[] = []
const fetchMock = vi.fn<typeof fetch>()

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => { resolve = complete })
  return { promise, resolve }
}

interface Worker {
  id: string
  finish: ReturnType<typeof deferred<void>>
  aborted: ReturnType<typeof deferred<void>>
  input?: AdapterInput
  signal?: AbortSignal
  holdAfterAbort?: boolean
  writeEvidence?: boolean
  writePath?: string
  ask?: boolean
  answered?: boolean
  reportStatus?: 'complete' | 'failed' | 'blocked'
}

interface Scenario {
  conversationId: string
  rootId?: string
  events: StreamEvent[]
  workers: Map<string, Worker>
  ended: ReturnType<typeof deferred<Extract<StreamEvent, { type: 'run.end' }>>>
  unsubscribe(): void
}

class ControlledAdapter implements AgentPlatformAdapter {
  readonly name = 'mock' as const
  readonly plans = new Map<string, DispatchPlanItem[]>()
  readonly workers = new Map<string, Worker>()
  readonly planPrompts: string[] = []
  readonly aggregatePrompts: string[] = []
  active = 0
  peak = 0

  async *stream(input: AdapterInput, signal: AbortSignal): AsyncIterable<StreamEvent> {
    const messageId = newMessageId()
    const base = { conversationId: input.conversationId, timestamp: Date.now() }
    yield { ...base, type: 'message.start', messageId, runId: input.runId, agentId: input.agentId }
    const plan = this.plans.get(input.agentId)
    if (plan && input.toolNames.includes('plan_tasks')) {
      this.planPrompts.push(input.prompt)
      yield { ...base, type: 'tool.call', messageId, callId: `${messageId}-plan`, toolName: 'plan_tasks', args: { reasoning: 'Independent deferred observations follow explicit prerequisites.', tasks: plan } }
      return
    }
    const worker = this.workers.get(input.agentId)
    if (!worker) {
      if (!input.toolNames.includes('plan_tasks')) this.aggregatePrompts.push(input.prompt)
      yield { ...base, type: 'part.start', messageId, partIndex: 0, part: { type: 'text', content: 'Fixture dispatch settled.' } }
      yield { ...base, type: 'part.end', messageId, partIndex: 0 }
      yield { ...base, type: 'message.end', messageId }
      return
    }
    this.active++
    this.peak = Math.max(this.peak, this.active)
    worker.signal = signal
    const onAbort = () => worker.aborted.resolve()
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const context = { conversationId: input.conversationId, agentId: input.agentId,
      runId: input.runId, workspacePath: input.workspacePath, abortSignal: signal }
    try {
      if (worker.writeEvidence) {
        const args = { path: worker.writePath ?? `evidence/${worker.id}.txt`, content: `Offline evidence for ${worker.id}` }
        const callId = `${messageId}-write`
        yield { ...base, type: 'tool.call', messageId, callId, toolName: 'fs_write', args }
        const result = await tools.execute('fs_write', args, context)
        if (!result.ok) throw new Error(`Fixture evidence write failed: ${result.error}`)
        yield { ...base, type: 'tool.result', messageId, callId, result: result.value, isError: false }
      }
      worker.input = input
      if (worker.ask) {
        const response = await tools.execute('ask_user', { questions: [{
          question: 'Continue?', header: 'Check', options: [{ label: 'Yes' }, { label: 'No' }],
        }] }, context)
        worker.answered = response.ok
      }
      await (worker.holdAfterAbort ? worker.finish.promise : Promise.race([worker.finish.promise, worker.aborted.promise]))
      if (!signal.aborted) {
        const args = { status: worker.reportStatus ?? 'complete', summary: `Observed ${worker.id}`,
          acceptanceResults: [{ criterion: 'Fixture observation is reported', passed: true, evidence: `Deferred ${worker.id} was explicitly released` }] }
        const callId = `${messageId}-report`
        yield { ...base, type: 'tool.call', messageId, callId, toolName: 'report_task_result', args }
        const result = await tools.execute('report_task_result', args, context)
        if (!result.ok) throw new Error(`Fixture report was invalid: ${result.error}`)
        yield { ...base, type: 'tool.result', messageId, callId, result: result.value, isError: false }
      }
      yield { ...base, type: 'message.end', messageId }
    } finally {
      this.active--
      signal.removeEventListener('abort', onAbort)
    }
  }
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'agenthub-scheduling-service-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', dataDir)
  ;[client, conversations, agents, { eventBus }, { pendingDispatchPlans: pending }, { toolRegistry: tools }, writes, evidence] = await Promise.all([
    import('@/db/client'), import('./conversation-service'), import('./agent-service'), import('./event-bus'),
    import('./pending-dispatch-plans'), import('./tools/registry'), import('./dispatch-file-writes'), import('./dispatch-run-evidence'),
  ])
})

beforeEach(() => {
  adapter = new ControlledAdapter()
  registry.adapter = adapter
  fetchMock.mockReset().mockRejectedValue(new Error('Network is disabled in the scheduling fixture'))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(async () => {
  for (const scenario of scenarios) {
    for (const worker of scenario.workers.values()) worker.finish.resolve()
    if (scenario.rootId) await conversations.abortRun(scenario.rootId)
  }
  for (const scenario of scenarios.splice(0)) {
    try { await scenario.ended.promise } finally { scenario.unsubscribe() }
  }
  expect(adapter.active).toBe(0)
  expect(fetchMock).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

afterAll(() => {
  client?.sqlite.close()
  delete (globalThis as { sqlite?: unknown }).sqlite
  vi.unstubAllEnvs()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

async function scenario(
  tasks: Array<Pick<DispatchPlanItem, 'id' | 'dependsOn' | 'expectedOutputs' | 'inputs' | 'requiredCommands' | 'targetPaths'>>,
  options: Partial<Worker> = {},
  request: { content?: string; manualReview?: boolean } = {},
) {
  const orchestrator = await agents.createCustomAgent({ name: 'Offline planner', avatar: '🤖', description: 'Scheduling fixture',
    capabilities: [], systemPrompt: 'Plan observations, then summarize.', modelProvider: 'openai', modelId: 'fixture-model',
    toolNames: ['plan_tasks'], skillIds: [], apiKey: 'fixture-not-a-credential' })
  await client.db.update(client.schema.agents).set({ isOrchestrator: true }).where(eq(client.schema.agents.id, orchestrator.id))
  const workers = new Map<string, Worker>()
  const plan: DispatchPlanItem[] = []
  for (const task of tasks) {
    const agent = await agents.createCustomAgent({ name: `Observer ${task.id}`, avatar: '🤖', description: 'Offline observer',
      capabilities: [], systemPrompt: 'Report one observation.', modelProvider: 'openai', modelId: 'fixture-model',
      toolNames: ['report_task_result', 'fs_write', 'ask_user'], skillIds: [], apiKey: 'fixture-not-a-credential' })
    const worker: Worker = { ...options, id: task.id, finish: deferred(), aborted: deferred() }
    workers.set(task.id, worker)
    adapter.workers.set(agent.id, worker)
    plan.push({ ...task, agentId: agent.id, task: `Summarize observation ${task.id}.`, taskKind: 'analysis',
      dependsOn: task.dependsOn ?? [], acceptanceCriteria: ['Fixture observation is reported'] })
  }
  adapter.plans.set(orchestrator.id, plan)
  const conversation = await conversations.createConversation({ mode: 'group', agentIds: [orchestrator.id, ...plan.map((task) => task.agentId)] })
  await conversations.setConversationApprovalMode(conversation.id, 'auto')
  const fixture: Scenario = { conversationId: conversation.id, events: [], workers, ended: deferred(), unsubscribe: () => {} }
  fixture.unsubscribe = eventBus.subscribe(({ event }) => {
    if (event.conversationId !== conversation.id) return
    fixture.events.push(event)
    if (event.type === 'dispatch.plan.pending' && !request.manualReview) setImmediate(() => pending.approve(event.pendingPlan.id))
    if (event.type === 'run.start' && !event.parentRunId) fixture.rootId = event.runId
    if (event.type === 'run.end' && event.runId === fixture.rootId) fixture.ended.resolve(event)
  })
  scenarios.push(fixture)
  const sent = await conversations.sendMessage({ conversationId: conversation.id, content: request.content ?? 'Coordinate these observations.' })
  expect(sent.runIds).toHaveLength(1)
  fixture.rootId = sent.runIds[0]
  return fixture
}

async function review(fixture: Scenario) {
  return vi.waitFor(() => {
    const plans = pending.listByConversation(fixture.conversationId)
    expect(plans).toHaveLength(1)
    return plans[0]
  }, { timeout: 5000 })
}

function progress(prompt: string) {
  const sections = [...prompt.matchAll(/<task_progress>([\s\S]*?)<\/task_progress>/g)]
  expect(sections).toHaveLength(1)
  return sections[0][1]
}

async function started(fixture: Scenario, ids: string[]) {
  await vi.waitFor(() => { for (const id of ids) expect(fixture.workers.get(id)?.input, `worker ${id}`).toBeDefined() })
}

function terminal(fixture: Scenario, id: string) {
  return fixture.events.filter((event) => event.type === 'dispatch.end' && event.taskId === id)
}

async function stoppedReview() {
  const fixture = await scenario([{ id: 'inspect' }], {}, { manualReview: true })
  const draft = await review(fixture)
  pending.revise(draft.id, 'Keep the original index.')
  const original = await review(fixture)
  // Exercise the on-disk state left by process loss without keeping an orphan Promise in this test.
  pending.reject(original.id)
  await fixture.ended.promise
  await new Promise<void>(resolve => setImmediate(resolve))
  const { dispatchReviews, agentRuns } = client.schema
  client.db.update(agentRuns).set({ status: 'running', finishedAt: null }).where(eq(agentRuns.id, original.runId)).run()
  client.db.update(dispatchReviews).set({ ownerPid: 2147483647, status: 'pending' })
    .where(eq(dispatchReviews.id, original.id)).run()
  fixture.events.length = 0
  return { fixture, original }
}

describe('Dispatch journal and decisions', () => {
  it('yields a slot during ask_user and reacquires it before the answer is returned', async () => {
    const { pendingQuestions } = await import('./pending-questions')
    const ids = ['A', 'B', 'C', 'D', 'E']
    const fixture = await scenario(ids.map(id => ({ id })), {}, { manualReview: true })
    const a = fixture.workers.get('A')!
    a.ask = true
    expect(pending.approve((await review(fixture)).id).ok).toBe(true)
    await started(fixture, ids)
    const [question] = pendingQuestions.listByConversation(fixture.conversationId)
    expect(question.runId).toBe(a.input?.runId)
    pendingQuestions.answer(question.id, { 'Continue?': { selectedLabels: ['Yes'] } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(a.answered).toBeUndefined()
    fixture.workers.get('B')!.finish.resolve()
    await vi.waitFor(() => expect(a.answered).toBe(true))
    for (const worker of fixture.workers.values()) worker.finish.resolve()
    expect((await fixture.ended.promise).status).toBe('complete')
    const { dispatchAttempts } = client.schema
    const rows = client.db.select().from(dispatchAttempts).where(eq(dispatchAttempts.parentRunId, fixture.rootId!)).all()
    expect(rows).toHaveLength(5)
    expect(rows.every(r => r.status === 'complete' && r.finishedAt && r.round === 1 && r.attempt === 1)).toBe(true)
    expect(JSON.stringify(rows)).not.toContain('fixture-not-a-credential')
  })

  it('cleans up interrupted questions without leaking the slot', async () => {
    const { pendingQuestions } = await import('./pending-questions')
    const fixture = await scenario([{ id: 'pause' }], { ask: true })
    await started(fixture, ['pause'])
    expect(pendingQuestions.listByConversation(fixture.conversationId)).toHaveLength(1)
    await conversations.abortRun(fixture.rootId!)
    expect((await fixture.ended.promise).status).toBe('aborted')
    expect(pendingQuestions.listByConversation(fixture.conversationId)).toHaveLength(0)
    const next = await scenario(['A', 'B', 'C', 'D'].map(id => ({ id })))
    await started(next, ['A', 'B', 'C', 'D'])
  })

  it('cancels an answered child queued to resume without requiring another task to finish', async () => {
    const { pendingQuestions } = await import('./pending-questions')
    const ids = ['A', 'B', 'C', 'D', 'E']
    const fixture = await scenario(ids.map(id => ({ id })), {}, { manualReview: true })
    const worker = fixture.workers.get('A')!
    worker.ask = true
    expect(pending.approve((await review(fixture)).id).ok).toBe(true)
    await started(fixture, ids)
    const [question] = pendingQuestions.listByConversation(fixture.conversationId)
    pendingQuestions.answer(question.id, { 'Continue?': { selectedLabels: ['Yes'] } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(worker.answered).toBeUndefined()
    expect(await conversations.abortRun(question.runId)).toBe(true)
    await vi.waitFor(() => expect(terminal(fixture, 'A')).toEqual([expect.objectContaining({ status: 'aborted' })]))
    for (const id of ids.slice(1)) expect(terminal(fixture, id)).toEqual([])
  })

  it('restores the first decision once, preserves feedback and never reruns planning on approval', async () => {
    const { restoreDispatchReviews } = await import('./agent-runner')
    const { fixture, original } = await stoppedReview()
    restoreDispatchReviews(fixture.conversationId)
    restoreDispatchReviews(fixture.conversationId)
    const restored = pending.listByConversation(fixture.conversationId)[0]
    expect(restored).toMatchObject({ recovered: true, runId: original.runId })
    expect(restored.id).not.toBe(original.id)
    expect(pending.approve(original.id).ok).toBe(false)
    expect(adapter.active).toBe(0)
    expect(fixture.events.some(e => e.type === 'run.start')).toBe(false)
    expect(pending.approve(restored.id).ok).toBe(true)
    expect(pending.approve(restored.id).ok).toBe(false)
    await started(fixture, ['inspect'])
    const worker = fixture.workers.get('inspect')!
    expect(worker.input?.prompt).toContain('Keep the original index.')
    expect(adapter.planPrompts).toHaveLength(2)
    worker.finish.resolve()
    await vi.waitFor(() => expect(fixture.events.some(e =>
      e.type === 'run.end' && e.runId === original.runId && e.status === 'complete')).toBe(true))
    const { finishAttempt } = await import('./dispatch-journal')
    expect(finishAttempt(worker.input!.runId, { status: 'failed', error: 'late' })).toBe(false)
  })

  it('refuses stale project approval and marks interrupted remediation without replay', async () => {
    const { restoreDispatchReviews } = await import('./agent-runner')
    const { fixture, original } = await stoppedReview()
    const { agentRuns, dispatchReviews } = client.schema
    await conversations.setConversationApprovalMode(fixture.conversationId, 'review')
    restoreDispatchReviews(fixture.conversationId)
    expect(pending.listByConversation(fixture.conversationId)).toEqual([])
    const lookup = () => client.db.select().from(agentRuns).where(eq(agentRuns.id, original.runId)).get()
    expect(lookup()?.status).toBe('aborted')
    const next = await stoppedReview()
    client.db.update(dispatchReviews).set({ round: 2 }).where(eq(dispatchReviews.id, next.original.id)).run()
    restoreDispatchReviews(next.fixture.conversationId)
    expect(pending.listByConversation(next.fixture.conversationId)).toEqual([])
    expect(adapter.active).toBe(0)
  })

  it('rechecks the recovered scope on approval and revision, before saving feedback', async () => {
    const { restoreDispatchReviews } = await import('./agent-runner')
    const { fixture } = await stoppedReview()
    const { conversationId } = fixture
    restoreDispatchReviews(conversationId)
    const { id } = await review(fixture)
    const { messages } = client.schema
    const persisted = () => client.db.select().from(messages).where(eq(messages.conversationId, conversationId)).all()
    const before = persisted()
    await conversations.setConversationApprovalMode(conversationId, 'review')
    expect(pending.approve(id).ok).toBe(false)
    expect((await conversations.reviseDispatchPlan({ conversationId, planId: id, feedback: 'Try again' })).ok).toBe(false)
    expect(persisted()).toEqual(before)
    expect(pending.reject(id)).toBe(true)
    await vi.waitFor(() => expect(fixture.events.some(e => e.type === 'run.end')).toBe(true))
    expect(adapter.active).toBe(0)
  })

  it('interrupts a lost execution without replaying it and cascades its journal on deletion', async () => {
    const { restoreDispatchReviews } = await import('./agent-runner')
    const { beginAttempt, finishAttempt } = await import('./dispatch-journal')
    const { fixture, original } = await stoppedReview()
    const { agentRuns, dispatchAttempts, dispatchReviews } = client.schema
    const parentRunId = original.runId
    client.db.update(dispatchReviews).set({ status: 'approved' }).where(eq(dispatchReviews.id, original.id)).run()
    const id = parentRunId + '-lost'
    beginAttempt({ id, parentRunId, round: 1, taskId: 'inspect', attempt: 1, agentId: original.plan[0].agentId })
    restoreDispatchReviews(fixture.conversationId)
    const attempt = () => client.db.select().from(dispatchAttempts).where(eq(dispatchAttempts.id, id)).get()
    expect(attempt()?.status).toBe('interrupted')
    expect(finishAttempt(id, { status: 'complete' })).toBe(false)
    expect(pending.listByConversation(fixture.conversationId)).toHaveLength(0)
    expect(adapter.active).toBe(0)
    client.db.delete(agentRuns).where(eq(agentRuns.id, parentRunId)).run()
    expect(attempt()).toBeUndefined()
    expect(client.db.select().from(dispatchReviews).where(eq(dispatchReviews.parentRunId, parentRunId)).all()).toEqual([])
  })
})

describe('AgentRunner DAG scheduling through real conversation services', () => {
  it('keeps the trigger beyond recent history and only carries revisions from approved plans', async () => {
    const initial = ['one', 'two', 'three']
    const fixture = await scenario([
      ...initial.map(id => ({ id })), { id: 'final', dependsOn: initial },
      { id: 'skipped', dependsOn: ['final'], requiredCommands: [{ command: 'node absent.cjs' }] },
    ], {}, { content: 'Preserve <source> & data.', manualReview: true })
    expect(pending.revise((await review(fixture)).id, 'Keep <first>.')).toBe(true)
    expect(pending.revise((await review(fixture)).id, 'Also keep <second>.')).toBe(true)
    const approved = await review(fixture)
    expect(adapter.planPrompts[2]).toMatch(/Keep &lt;first&gt;\.[\s\S]*Also keep &lt;second&gt;\./)
    fixture.workers.get('final')!.reportStatus = 'blocked'
    expect(pending.approve(approved.id).ok).toBe(true)
    for (const id of initial) fixture.workers.get(id)!.finish.resolve()
    await started(fixture, ['final'])
    const final = fixture.workers.get('final')!
    const child = final.input!.prompt
    expect(fixture.events.filter(event => event.type === 'message.end').length).toBeGreaterThan(5)
    expect(child).toContain('<original_request>Preserve &lt;source&gt; &amp; data.</original_request>')
    final.finish.resolve()
    const remediation = await review(fixture)
    const replan = adapter.planPrompts[3]
    expect(progress(replan)).toContain('<command cwd="." status="pending">node absent.cjs</command>')
    expect(fixture.workers.get('skipped')!.input).toBeUndefined()
    expect(pending.revise(remediation.id, 'Discard this draft.')).toBe(true)
    expect(pending.reject((await review(fixture)).id)).toBe(true)
    expect((await fixture.ended.promise).status).toBe('complete')
    const [aggregate] = adapter.aggregatePrompts
    for (const prompt of [child, replan, aggregate]) {
      expect(prompt.match(/Preserve &lt;source&gt; &amp; data\./g)).toHaveLength(1)
      expect(prompt).toMatch(/<approved_revisions>[\s\S]*Keep &lt;first&gt;\.[\s\S]*Also keep &lt;second&gt;\.[\s\S]*<\/approved_revisions>/)
      expect(prompt).not.toContain('Discard this draft.')
    }
    expect(progress(aggregate)).toBe(progress(replan))
  })

  it('deduplicates a pinned trigger and retires old verification when a replanned task reuses its ID', async () => {
    const fixture = await scenario([{ id: 'verify', requiredCommands: [{ command: 'node check.cjs' }] }],
      { reportStatus: 'blocked' }, { content: 'Pinned constraint.', manualReview: true })
    const first = await review(fixture)
    const trigger = fixture.events.find(event => event.type === 'run.start')!.triggerMessageId
    await conversations.togglePinnedMessage(fixture.conversationId, trigger)
    expect(pending.approve(first.id).ok).toBe(true)
    await started(fixture, ['verify'])
    const worker = fixture.workers.get('verify')!
    expect(worker.input!.prompt.match(/Pinned constraint\./g)).toHaveLength(1)
    expect(worker.input!.prompt).toContain('<original_request>Pinned constraint.</original_request>')
    writeFileSync(path.join(worker.input!.workspacePath, 'check.cjs'), 'process.exit(0)')
    adapter.plans.set(first.agentId, [{ ...first.plan[0], task: 'Summarize revised observations.', requiredCommands: undefined }])
    worker.finish.resolve()
    const replacement = await review(fixture)
    expect(progress(adapter.planPrompts[1])).toContain('status="succeeded">node check.cjs</command>')
    worker.reportStatus = 'complete'
    expect(pending.approve(replacement.id).ok).toBe(true)
    expect((await fixture.ended.promise).status).toBe('complete')
    expect(terminal(fixture, 'verify')).toMatchObject([{ status: 'failed' }, { status: 'complete' }])
    expect(progress(adapter.aggregatePrompts[0])).not.toContain('node check.cjs')
  }, 10000)

  it('does not accept feedback when the planner returns text and the old plan is approved', async () => {
    const fixture = await scenario([{ id: 'observer' }], {}, { manualReview: true })
    const first = await review(fixture)
    adapter.plans.delete(first.agentId)
    expect(pending.revise(first.id, 'Unapplied request.')).toBe(true)
    const unchanged = await review(fixture)
    expect(unchanged.plan).toEqual(first.plan)
    expect(pending.approve(unchanged.id).ok).toBe(true)
    await started(fixture, ['observer'])
    const worker = fixture.workers.get('observer')!
    worker.finish.resolve()
    expect((await fixture.ended.promise).status).toBe('complete')
    for (const prompt of [worker.input!.prompt, adapter.aggregatePrompts[0]]) {
      expect(prompt).not.toContain('Unapplied request.')
      expect(prompt).not.toContain('<approved_revisions>')
    }
  })

  it('retains files but retires a failed exploratory command on a freshly verified retry', async () => {
    const fixture = await scenario([
      { id: 'verify', targetPaths: ['evidence/verify.txt'], requiredCommands: [{ command: 'node --test check.cjs' }] },
      { id: 'waiting' },
      { id: 'publish', dependsOn: ['verify'] },
    ], { writeEvidence: true })
    await started(fixture, ['verify', 'waiting'])
    const worker = fixture.workers.get('verify')!
    worker.writeEvidence = false
    const { runId, workspacePath } = worker.input!
    writeFileSync(path.join(workspacePath, 'check.cjs'), 'require("node:assert").strictEqual(1 + 1, 2)')
    evidence.recordRunCommand(runId, {
      command: 'ls frontend/node_modules', cwd: workspacePath, exitCode: 1, isError: true, timedOut: false,
    })
    worker.finish.resolve()
    await vi.waitFor(() => expect(terminal(fixture, 'verify')).toHaveLength(1), { timeout: 10000 })
    expect(terminal(fixture, 'verify')[0]).toMatchObject({ status: 'complete' })
    expect(fixture.events.filter(e => e.type === 'dispatch.start' && e.taskId === 'verify')).toHaveLength(2)
    expect(worker.input!.prompt).toContain('ls frontend/node_modules')
    const attempts = client.db.select().from(client.schema.dispatchAttempts)
      .where(eq(client.schema.dispatchAttempts.parentRunId, fixture.rootId!)).all()
      .filter(row => row.taskId === 'verify').sort((a, b) => a.attempt - b.attempt)
    expect(attempts).toMatchObject([
      { status: 'failed', error: expect.stringContaining('ls frontend/node_modules'), commandChecks: ['succeeded'] },
      { status: 'complete', error: null, commandChecks: ['succeeded'] },
    ])
    await started(fixture, ['publish'])
    for (const id of ['publish', 'waiting']) fixture.workers.get(id)!.finish.resolve()
    expect((await fixture.ended.promise).status).toBe('complete')
  }, 15000)

  it.each([false, true])('gates two directories independently and resumes only after repair (%s)', async (repair) => {
    const fixture = await scenario([
      { id: 'verify', requiredCommands: [
        { command: 'node check.cjs', cwd: 'frontend' },
        { command: 'node check.cjs', cwd: 'backend' },
      ] },
      { id: 'waiting' },
      { id: 'publish', dependsOn: ['verify'] },
    ])
    await started(fixture, ['verify', 'waiting'])
    const worker = fixture.workers.get('verify')!
    const root = worker.input!.workspacePath
    for (const dir of ['frontend', 'backend']) mkdirSync(path.join(root, dir), { recursive: true })
    writeFileSync(path.join(root, 'backend/check.cjs'), 'process.exit(0)')
    writeFileSync(path.join(root, 'frontend/check.cjs'), repair
      ? "const fs = require('node:fs'); if (!fs.existsSync('retry')) { fs.writeFileSync('retry', '1'); process.exit(1) }"
      : 'process.exit(1)')
    worker.finish.resolve()
    await vi.waitFor(() => expect(terminal(fixture, 'verify')).toHaveLength(1), { timeout: 15000 })
    expect(fixture.events.filter((e) => e.type === 'dispatch.start' && e.taskId === 'verify'))
      .toHaveLength(repair ? 2 : 4)
    if (repair) {
      expect(terminal(fixture, 'verify')[0]).toMatchObject({ status: 'complete' })
      await started(fixture, ['publish'])
      const retry = progress(worker.input!.prompt)
      expect(retry).toContain('<criterion status="reported_pass">Fixture observation is reported</criterion>')
      expect(retry).toContain('<command cwd="frontend" status="failed">node check.cjs</command>')
      expect(retry).toContain('<command cwd="backend" status="succeeded">node check.cjs</command>')
      for (const id of ['publish', 'waiting']) fixture.workers.get(id)!.finish.resolve()
      expect((await fixture.ended.promise).status).toBe('complete')
      const summary = progress(adapter.aggregatePrompts[0])
      expect(summary).toContain('<command cwd="frontend" status="succeeded">node check.cjs</command>')
      expect(summary).toContain('<command cwd="backend" status="succeeded">node check.cjs</command>')
      expect(summary).not.toContain('status="failed"')
    } else {
      expect(terminal(fixture, 'verify')[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('frontend') })
      expect(terminal(fixture, 'publish')).toEqual([expect.objectContaining({ status: 'skipped' })])
      expect(fixture.workers.get('publish')?.input).toBeUndefined()
    }
  }, 20000)

  it('reconciles a compound retry at its starting cwd and the actual check in the nested directory', async () => {
    const command = 'cd frontend && node check.cjs'
    const fixture = await scenario([
      { id: 'verify', requiredCommands: [{ command, cwd: 'packages' }] },
      { id: 'waiting' },
    ])
    await started(fixture, ['verify', 'waiting'])
    const worker = fixture.workers.get('verify')!
    const { runId, workspacePath } = worker.input!
    const start = path.join(workspacePath, 'packages')
    const dir = path.join(start, 'frontend')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(start, 'check.cjs'), 'process.exit(1)')
    writeFileSync(path.join(dir, 'check.cjs'), 'process.exit(0)')
    const failure = { exitCode: 1, isError: true, timedOut: false }
    evidence.recordRunCommand(runId, { ...failure, command, cwd: start })
    evidence.recordRunCommand(runId, { ...failure, command: 'node check.cjs', cwd: dir })
    worker.finish.resolve()
    await vi.waitFor(() => expect(terminal(fixture, 'verify')).toHaveLength(1), { timeout: 10000 })
    expect(terminal(fixture, 'verify')[0]).toMatchObject({ status: 'complete' })
    expect(fixture.events.filter((e) => e.type === 'dispatch.start' && e.taskId === 'verify')).toHaveLength(1)
  }, 15000)

  it('keeps missing-cwd and rejected commands pending while reporting a real exit 23 as failed', async () => {
    const { pendingBashCommands } = await import('./pending-bash-commands')
    const fixture = await scenario([
      { id: 'verify', requiredCommands: [
        { command: 'node check.cjs', cwd: 'missing' },
        { command: 'pnpm install --offline' },
        { command: 'node check.cjs' },
      ] },
      { id: 'publish', dependsOn: ['verify'] },
    ], {}, { manualReview: true })
    expect(pending.approve((await review(fixture)).id).ok).toBe(true)
    await started(fixture, ['verify'])
    const worker = fixture.workers.get('verify')!
    writeFileSync(path.join(worker.input!.workspacePath, 'check.cjs'), 'process.exit(23)')
    const unsubscribe = eventBus.subscribe(({ event }) => {
      if (event.conversationId === fixture.conversationId && event.type === 'bash_command.pending') {
        setImmediate(() => pendingBashCommands.reject(event.pendingCommand.id))
      }
    })
    try {
      worker.finish.resolve()
      expect(pending.reject((await review(fixture)).id)).toBe(true)
      expect((await fixture.ended.promise).status).toBe('complete')
      expect(terminal(fixture, 'verify')).toMatchObject([{ status: 'failed', error: expect.stringContaining('missing') }])
      expect(terminal(fixture, 'publish')).toMatchObject([{ status: 'skipped' }])
      expect(worker.input!.prompt).toContain('User rejected command execution')
      expect(worker.input!.prompt).toContain('exitCode="23"')
      for (const prompt of [worker.input!.prompt, adapter.planPrompts[1], adapter.aggregatePrompts[0]]) {
        const checks = progress(prompt)
        expect(checks).toContain('<command cwd="missing" status="pending">node check.cjs</command>')
        expect(checks).toContain('<command cwd="." status="pending">pnpm install --offline</command>')
        expect(checks).toContain('<command cwd="." status="failed">node check.cjs</command>')
      }
    } finally {
      unsubscribe()
    }
  }, 15000)

  it('cannot reuse a previous success after preparation is denied on the next attempt', async () => {
    const { pendingBashCommands } = await import('./pending-bash-commands')
    const fixture = await scenario([
      { id: 'verify', requiredCommands: [{ command: 'cd frontend && node check.cjs' }] },
      { id: 'waiting' },
    ])
    await started(fixture, ['verify', 'waiting'])
    const worker = fixture.workers.get('verify')!
    const dir = path.join(worker.input!.workspacePath, 'frontend')
    mkdirSync(dir, { recursive: true })
    // First verification succeeds but leaves a package requiring preparation on retry.
    writeFileSync(path.join(dir, 'check.cjs'), "require('node:fs').writeFileSync('package.json', '{}')")
    worker.reportStatus = 'failed'
    const unsubscribe = eventBus.subscribe(({ event }) => {
      if (event.conversationId !== fixture.conversationId) return
      if (event.type === 'dispatch.start' && event.taskId === 'verify') worker.reportStatus = 'complete'
      if (event.type === 'bash_command.pending') setImmediate(() => pendingBashCommands.reject(event.pendingCommand.id))
    })
    try {
      worker.finish.resolve()
      await vi.waitFor(() => expect(terminal(fixture, 'verify')).toHaveLength(1), { timeout: 10000 })
      expect(fixture.events.filter((event) => event.type === 'bash_command.pending')).toHaveLength(3)
      expect(terminal(fixture, 'verify')[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('pnpm install') })
      expect(progress(worker.input!.prompt)).toContain('<command cwd="." status="pending">cd frontend &amp;&amp; node check.cjs</command>')
    } finally {
      unsubscribe()
    }
  }, 15000)

  it('releases C after A semantic completion while unrelated B remains active', async () => {
    const fixture = await scenario([{ id: 'A' }, { id: 'B' }, { id: 'C', dependsOn: ['A'] }])
    await started(fixture, ['A', 'B'])
    expect(fixture.workers.get('C')?.input).toBeUndefined()
    fixture.workers.get('A')!.finish.resolve()
    await started(fixture, ['C'])
    expect(terminal(fixture, 'A')).toEqual([expect.objectContaining({ status: 'complete' })])
    expect(terminal(fixture, 'B')).toHaveLength(0)
    const a = fixture.events.find((event) => event.type === 'dispatch.start' && event.taskId === 'A')
    expect(a).toMatchObject({ type: 'dispatch.start' })
    if (a?.type !== 'dispatch.start') throw new Error('A dispatch did not start')
    const persisted = await client.db.query.agentRuns.findFirst({ where: eq(client.schema.agentRuns.id, a.childRunId) })
    expect(persisted?.status).toBe('complete')
    fixture.workers.get('C')!.finish.resolve()
    fixture.workers.get('B')!.finish.resolve()
    expect((await fixture.ended.promise).status).toBe('complete')
    for (const id of ['A', 'B', 'C']) expect(terminal(fixture, id)).toHaveLength(1)
  })

  it('shares four execution slots across independent conversations and admits the next waiter once', async () => {
    const left = await scenario([{ id: 'L1' }, { id: 'L2' }, { id: 'L3' }])
    await started(left, ['L1', 'L2', 'L3'])
    const right = await scenario([{ id: 'R1' }, { id: 'R2' }, { id: 'R3' }])
    await started(right, ['R1'])
    expect(adapter.active).toBe(4)
    expect(right.workers.get('R2')?.input).toBeUndefined()
    expect(right.workers.get('R3')?.input).toBeUndefined()
    left.workers.get('L1')!.finish.resolve()
    await started(right, ['R2'])
    expect(right.workers.get('R3')?.input).toBeUndefined()
    for (const fixture of [left, right]) for (const worker of fixture.workers.values()) worker.finish.resolve()
    expect((await left.ended.promise).status).toBe('complete')
    expect((await right.ended.promise).status).toBe('complete')
    expect(adapter.peak).toBe(4)
    for (const fixture of [left, right]) for (const id of fixture.workers.keys()) expect(terminal(fixture, id)).toHaveLength(1)
  })

  it('propagates a blocked semantic report through descendants while an independent child continues', async () => {
    const fixture = await scenario([{ id: 'A' }, { id: 'B' }, { id: 'C', dependsOn: ['A'] }, { id: 'D', dependsOn: ['C'] }])
    fixture.workers.get('A')!.reportStatus = 'blocked'
    await started(fixture, ['A', 'B'])
    fixture.workers.get('A')!.finish.resolve()
    await vi.waitFor(() => {
      expect(terminal(fixture, 'A')).toEqual([expect.objectContaining({ status: 'failed' })])
      for (const id of ['C', 'D']) expect(terminal(fixture, id)).toEqual([expect.objectContaining({ status: 'skipped' })])
    })
    expect(terminal(fixture, 'B')).toHaveLength(0)
    expect(fixture.workers.get('B')!.signal?.aborted).toBe(false)
    for (const id of ['C', 'D']) expect(fixture.workers.get(id)?.input).toBeUndefined()
    const aRunId = fixture.workers.get('A')!.input!.runId
    expect(fixture.events.find((event) => event.type === 'run.end' && event.runId === aRunId)).toMatchObject({ status: 'complete' })
    await conversations.abortRun(fixture.rootId!)
    expect((await fixture.ended.promise).status).toBe('aborted')
    for (const id of ['A', 'B', 'C', 'D']) expect(terminal(fixture, id)).toHaveLength(1)
  })

  it('skips a required-input consumer once when its successful producer omits an optional document', async () => {
    const fixture = await scenario([
      { id: 'A', expectedOutputs: [{ id: 'notes', type: 'document', required: false }] },
      { id: 'B' },
      { id: 'C', dependsOn: ['A'], inputs: [{ fromTaskId: 'A', outputId: 'notes', required: true }] },
    ])
    await started(fixture, ['A', 'B'])
    fixture.workers.get('A')!.finish.resolve()
    await vi.waitFor(() => {
      expect(terminal(fixture, 'A')).toEqual([expect.objectContaining({ status: 'complete' })])
      expect(terminal(fixture, 'C')).toEqual([expect.objectContaining({ status: 'skipped', error: expect.stringContaining('notes') })])
    })
    expect(fixture.workers.get('C')?.input).toBeUndefined()
    expect(fixture.events.some((event) => event.type === 'dispatch.start' && event.taskId === 'C')).toBe(false)
    expect(terminal(fixture, 'B')).toHaveLength(0)
    expect(fixture.workers.get('B')!.signal?.aborted).toBe(false)
    await conversations.abortRun(fixture.rootId!)
    expect((await fixture.ended.promise).status).toBe('aborted')
    expect(terminal(fixture, 'C')).toHaveLength(1)
  })

  it('retains overlapping write conflicts in the aborted parent after drain and before evidence cleanup', async () => {
    const fixture = await scenario([{ id: 'A' }, { id: 'B' }], {
      writeEvidence: true, writePath: 'shared/overlap.txt', holdAfterAbort: true,
    })
    await started(fixture, ['A', 'B'])
    const runIds = ['A', 'B'].map((id) => fixture.workers.get(id)!.input!.runId)
    const absolutePath = path.join(fixture.workers.get('A')!.input!.workspacePath, 'shared/overlap.txt')
    expect(writes.getFileWrites(runIds[0]).get(absolutePath)).not.toBe(writes.getFileWrites(runIds[1]).get(absolutePath))
    expect(await conversations.abortRun(fixture.rootId!)).toBe(true)
    await Promise.all([...fixture.workers.values()].map((worker) => worker.aborted.promise))
    fixture.workers.get('A')!.finish.resolve()
    await vi.waitFor(() => expect(fixture.events.some((event) => event.type === 'run.end' && event.runId === runIds[0])).toBe(true))
    expect(fixture.events.some((event) => event.type === 'run.end' && event.runId === fixture.rootId)).toBe(false)
    for (const runId of runIds) {
      expect(writes.getFileWrites(runId).has(absolutePath)).toBe(true)
      expect(evidence.getRunToolEvidence(runId).fileWrites).toHaveLength(1)
    }
    fixture.workers.get('B')!.finish.resolve()
    const end = await fixture.ended.promise
    expect(end.status).toBe('aborted')
    expect(end.error).toContain(absolutePath)
    for (const id of ['A', 'B']) {
      expect(end.error).toMatch(new RegExp(`\\b${id}\\b`))
      expect(terminal(fixture, id)).toEqual([expect.objectContaining({ status: 'aborted' })])
    }
    const persisted = await client.db.query.agentRuns.findFirst({ where: eq(client.schema.agentRuns.id, fixture.rootId!) })
    expect(persisted).toMatchObject({ status: 'aborted', error: end.error })
    for (const runId of runIds) {
      expect(writes.getFileWrites(runId).size).toBe(0)
      expect(evidence.getRunToolEvidence(runId)).toEqual({ fileWrites: [], commands: [] })
      expect(fixture.events.filter((event) => event.type === 'run.end' && event.runId === runId)).toHaveLength(1)
    }
  })

  it('drains an uncooperative child on parent abort, cancels queued work once, and cleans only owned evidence', async () => {
    const unrelated = await scenario([{ id: 'U' }], { writeEvidence: true })
    await started(unrelated, ['U'])
    const fixture = await scenario([{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'D' }, { id: 'E' }, { id: 'P', dependsOn: ['A'] }], { writeEvidence: true })
    fixture.workers.get('A')!.holdAfterAbort = true
    await started(fixture, ['A', 'B', 'C'])
    const owned = ['A', 'B', 'C'].map((id) => fixture.workers.get(id)!.input!.runId)
    const unrelatedRun = unrelated.workers.get('U')!.input!.runId
    for (const runId of [...owned, unrelatedRun]) {
      expect(writes.getFileWrites(runId).size).toBe(1)
      expect(evidence.getRunToolEvidence(runId).fileWrites).toHaveLength(1)
    }
    expect(await conversations.abortRun(fixture.rootId!)).toBe(true)
    await fixture.workers.get('A')!.aborted.promise
    await vi.waitFor(() => { for (const id of ['D', 'E', 'P']) expect(terminal(fixture, id)).toEqual([expect.objectContaining({ status: 'aborted' })]) })
    expect(fixture.events.some((event) => event.type === 'run.end' && event.runId === fixture.rootId)).toBe(false)
    expect(unrelated.workers.get('U')!.signal?.aborted).toBe(false)
    expect(writes.getFileWrites(owned[0]).size).toBe(1)
    fixture.workers.get('A')!.finish.resolve()
    expect((await fixture.ended.promise).status).toBe('aborted')
    for (const id of ['A', 'B', 'C', 'D', 'E', 'P']) expect(terminal(fixture, id)).toHaveLength(1)
    for (const id of ['D', 'E', 'P']) expect(fixture.workers.get(id)?.input).toBeUndefined()
    for (const runId of owned) {
      expect(writes.getFileWrites(runId).size).toBe(0)
      expect(evidence.getRunToolEvidence(runId)).toEqual({ fileWrites: [], commands: [] })
      expect(fixture.events.filter((event) => event.type === 'run.end' && event.runId === runId)).toHaveLength(1)
    }
    expect(writes.getFileWrites(unrelatedRun).size).toBe(1)
    expect(evidence.getRunToolEvidence(unrelatedRun).fileWrites).toHaveLength(1)
    unrelated.workers.get('U')!.finish.resolve()
    expect((await unrelated.ended.promise).status).toBe('complete')
    expect(writes.getFileWrites(unrelatedRun).size).toBe(0)
    expect(evidence.getRunToolEvidence(unrelatedRun)).toEqual({ fileWrites: [], commands: [] })
  })
})
