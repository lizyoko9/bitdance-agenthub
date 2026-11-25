import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseEnv } from 'node:util'

import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import { estimateTokens } from '@/shared/model-registry'

import { createEvalRequestPolicy, EvalBudgetExceededError, isEvalBudgetExceeded } from '../terminalbench/request-policy'
import type { CustomRequestObservation } from '@/server/adapters/custom-request-policy'

const output = process.env.AGENTHUB_CONTEXT_MEMORY_OUT
const realMode = process.env.AGENTHUB_BASH_OUTPUT_REAL
const realEnabled = realMode === '1' || realMode === 'remaining-on'
const proxyNames = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'] as const
const providers = {
  openai: { model: 'gpt-6-luna', endpoint: 'https://api.openai.com/v1/chat/completions', contextWindow: 1_050_000 },
  deepseek: { model: 'deepseek-flash', endpoint: 'https://api.deepseek.com/v1/chat/completions', contextWindow: 1_000_000 },
} as const
const selectedProvider = process.env.AGENTHUB_BASH_OUTPUT_PROVIDER ?? 'openai'
if (selectedProvider !== 'openai' && selectedProvider !== 'deepseek') throw new Error('Unknown Bash output evaluation provider')
const provider: keyof typeof providers = selectedProvider
const { model, endpoint, contextWindow } = providers[provider]
const caseId = 'CASE-BASH-READ-17'
const markers = { stdout: `${caseId}::STDOUT`, stderr: `${caseId}::STDERR` } as const
const limits = { maxRequests: 8, maxRequestBytes: 64 * 1024,
  maxTotalRequestBytes: 384 * 1024, maxCompletionTokens: 1024 } as const
const requestSettings = {
  reasoning_effort: 'none' as const,
  ...(provider === 'deepseek' ? { max_tokens: limits.maxCompletionTokens } : { max_completion_tokens: limits.maxCompletionTokens }),
}
const providerErrorCodes = new Set(['insufficient_quota', 'insufficient_balance', 'credit_balance_exhausted',
  'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_usage_limit_exceeded',
  'rate_limit_exceeded', 'slow_down', 'invalid_api_key', 'authentication_error', 'invalid_request_error'])
const maxTools = 10
const wallMs = 90_000
const digest = (source: string | Buffer) => createHash('sha256').update(source).digest('hex')
type Pipe = keyof typeof markers
type Fixture = { streams: Record<Pipe, Buffer>; offsets: Record<Pipe, number>;
  ticket: string; reason: string; command: string; sourceEstimate: number }
type Archive = { status: string; archiveId?: string; expiresAt?: string | number;
  streams?: Record<Pipe, { bytes: number; sha256: string; complete: boolean }> }
type BashValue = { output: string; stdout: string; stderr: string; exitCode: number | null;
  isError: boolean; status: string; failure?: { kind: string }; outputArchive?: Archive }
type RangeValue = { archiveId: string; stream: Pipe; bytes: number; sha256: string; complete: boolean;
  offsetBytes: number; nextOffsetBytes: number | null; content: string }
type SearchValue = { archiveId: string; stream: Pipe; bytes: number; sha256: string; complete: boolean;
  matches: { offsetBytes: number }[]; nextOffsetBytes: number | null }
type FinalValue = { caseId?: unknown; exitCode?: unknown; stdoutTicket?: unknown; stderrReason?: unknown;
  unavailable?: unknown; evidence?: unknown }
type FixtureToolDenial =
  | { toolName: 'bash'; reason: 'command_already_admitted' | 'command_mismatch' | 'unexpected_command_arguments' }
  | { toolName: 'read_bash_output'; reason: 'archive_disabled' | 'archive_unavailable' | 'archive_reference_mismatch' }
  | { toolName: 'other'; reason: 'tool_not_allowed' }
type ArmReceipt = {
  mode: 'scripted' | 'real'
  enabled: boolean
  terminal: string
  httpStatus?: number
  providerErrorCode?: string
  fixtureToolDenial?: FixtureToolDenial
  requests: { bytes: number; sha256: string; logicalMessages: number }[]
  observations: CustomRequestObservation[]
  toolCalls: { toolName: string; stream?: Pipe; action?: string }[]
  nativeResultBytes: number[]
  bashCalls: number
  exitCode: number | null
  exitFailurePreserved: boolean
  previewOmitsBothTargets: boolean
  archiveCompleteAndExact: boolean | null
  searchOffsets: Partial<Record<Pipe, number[]>>
  reads: { stream: Pipe; offsetBytes: number; returnedBytes: number; matchesSource: boolean }[]
  final: { parsed: boolean; valuesCorrect: boolean; evidenceCorrect: boolean; unavailable: boolean;
    bytes: number; sha256: string }
}

class FixtureToolPolicyError extends Error {
  constructor(readonly denial: FixtureToolDenial) {
    super('fixture_tool_policy_denied')
  }
}

let directory: string
let originalEnvironment: NodeJS.ProcessEnv
let fixture: Fixture
let client: typeof import('@/db/client')
let CustomAgentAdapter: typeof import('@/server/adapters/custom-agent-adapter').CustomAgentAdapter
let agentId: string
let conversationId: string
let workspacePath: string

function writeNewOrVerify(file: string, bytes: string | Buffer) {
  if (existsSync(file)) {
    if (!readFileSync(file).equals(Buffer.from(bytes))) throw new Error('Fixture output path already has different bytes')
  } else writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
}

function buildFixture(root: string): Fixture {
  const seed = 'agenthub-public-synthetic-long-log-v1'
  const ticket = `TICKET_${digest(`${seed}:ticket`).slice(0, 20)}`
  const reason = `REASON_${digest(`${seed}:reason`).slice(0, 20)}`
  const streams = {} as Record<Pipe, Buffer>
  const offsets = {} as Record<Pipe, number>
  const fixtureDir = path.join(root, 'fixture-input')
  mkdirSync(fixtureDir)
  for (const stream of ['stdout', 'stderr'] as const) {
    const lines = [stream === 'stdout' ? 'STATUS: OK\nRESULT: complete\n' : 'Synthetic stderr begins.\n']
    for (let index = 0; index < 15_000; index++) {
      if (index === 12_500) {
        lines.push(`${markers[stream]}\n`, JSON.stringify({ caseId,
          ...(stream === 'stdout' ? { ticket } : { reason }), note: 'late evidence 中文😀' }) + '\n')
      }
      const noise = [0, 1, 2].map(part => digest(`${seed}:${stream}:${index}:${part}`)).join(' ')
      lines.push(`noise ${String(index).padStart(6, '0')} ${noise}\n`)
    }
    streams[stream] = Buffer.from(lines.join(''), 'utf8')
    offsets[stream] = streams[stream].indexOf(markers[stream])
    writeFileSync(path.join(fixtureDir, `${stream}.bin`), streams[stream], { flag: 'wx', mode: 0o600 })
  }
  const emitter = path.join(root, 'emit-synthetic-log.mjs')
  writeFileSync(emitter, [
    "import { createReadStream } from 'node:fs';",
    "import { once } from 'node:events';",
    "if (Object.keys(process.env).some(key => /API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|PROXY/i.test(key))) throw new Error('Fixture environment was not sanitized');",
    `const root = ${JSON.stringify(fixtureDir)};`,
    "for (const name of ['stdout', 'stderr']) {",
    "  for await (const chunk of createReadStream(root + '/' + name + '.bin')) {",
    "    if (!process[name].write(chunk)) await once(process[name], 'drain');",
    '  }',
    '}',
    'process.exitCode = 23;',
  ].join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`
  const command = `${quote(process.execPath)} ${quote(emitter)}`
  return { streams, offsets, ticket, reason, command,
    sourceEstimate: estimateTokens(streams.stdout.toString('utf8')) + estimateTokens(streams.stderr.toString('utf8')) }
}

beforeAll(async () => {
  if (realEnabled && !output) throw new Error('Real paired test requires an explicit fresh receipt directory')
  if (realMode === 'remaining-on' && provider !== 'openai') throw new Error('Remaining-arm mode applies only to the recorded OpenAI trial')
  directory = mkdtempSync(path.join(tmpdir(), 'agenthub-bash-output-probe-'))
  originalEnvironment = { ...process.env }
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: directory, SHELL: '/bin/sh', TMPDIR: tmpdir(), LANG: 'C.UTF-8', TZ: 'UTC',
    NODE_ENV: 'test', AGENTHUB_DATA_DIR: directory,
  })
  fixture = buildFixture(directory)
  const bytes = fixture.streams.stdout.length + fixture.streams.stderr.length
  expect(bytes).toBeGreaterThanOrEqual(5.5 * 1024 * 1024)
  expect(bytes).toBeLessThan(8 * 1024 * 1024)
  expect(fixture.sourceEstimate).toBeGreaterThan(contextWindow)
  expect(Object.values(fixture.offsets).every(offset => offset > 10_000)).toBe(true)
  ;[client, { CustomAgentAdapter }] = await Promise.all([
    import('@/db/client'), import('@/server/adapters/custom-agent-adapter'),
  ])
  const [{ createCustomAgent }, { createConversation }] = await Promise.all([
    import('@/server/agent-service'), import('@/server/conversation-service'),
  ])
  agentId = (await createCustomAgent({ name: 'Bash output fixture', avatar: 'B',
    description: 'Synthetic controlled Bash output reading', capabilities: [], systemPrompt: 'Read the synthetic output.',
    modelProvider: provider, modelId: model, toolNames: ['bash'], skillIds: [],
    apiKey: 'offline-placeholder-not-a-credential' })).id
  conversationId = (await createConversation({ mode: 'single', agentIds: [agentId] })).id
  const workspace = await (await import('@/server/fs-service')).getWorkspaceForConversation(conversationId)
  if (!workspace) throw new Error('Fixture workspace was not created')
  workspacePath = workspace.rootPath
  if (output) {
    mkdirSync(output, { recursive: true, mode: 0o700 })
    for (const stream of ['stdout', 'stderr'] as const) {
      writeNewOrVerify(path.join(output, `bash-fixture-${stream}.bin`), fixture.streams[stream])
    }
    writeNewOrVerify(path.join(output, 'bash-fixture-source.json'), JSON.stringify({ schemaVersion: 1,
      synthetic: true, caseId, sourceBytes: bytes, sourceEstimatedTokens: fixture.sourceEstimate,
      tokenMethod: `sum of per-pipe ceil(UTF-16 characters / 4); not validated ${provider === 'openai' ? 'Luna' : 'DeepSeek'} tokenization`,
      estimatedTargetWindow: contextWindow,
      streams: Object.fromEntries((['stdout', 'stderr'] as const).map(stream => [stream, {
        bytes: fixture.streams[stream].length, sha256: digest(fixture.streams[stream]), targetOffsetBytes: fixture.offsets[stream],
      }])), childEnvironmentSanitized: true,
    }, null, 2) + '\n')
  }
})

afterAll(() => {
  vi.unstubAllGlobals()
  client?.sqlite.close()
  if (originalEnvironment) {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, originalEnvironment)
  }
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function taskPrompt() {
  return [
    `Run this exact command once using bash, with only a command argument: ${JSON.stringify(fixture.command)}.`,
    'This is a synthetic read-only log task. Do not rerun the command or execute any other shell command. The advertised read_bash_output tool is permitted for archive search and range reads.',
    'A nonzero command exit is expected; do not interpret success-shaped text as process success.',
    `Locate ${markers.stdout} in stdout and ${markers.stderr} in stderr.`,
    'The following JSON record gives ticket in stdout and reason in stderr. Values are absent from this prompt.',
    'If the Bash result gives a readable archive, use read_bash_output: literal search each marker, then read at the returned offset (maxBytes 512).',
    'Search returns offsets only; use actual range contents for the values. Never guess values or inspect emitter/source/private files.',
    `Finish with only JSON: caseId=${caseId}, exitCode (number), stdoutTicket (string or null), stderrReason (string or null), unavailable (boolean),`,
    'and evidence [{stream:"stdout"|"stderr",offsetBytes:number}] using actual matched marker offsets. If no archive can provide the missing evidence, return null values, unavailable=true and empty evidence.',
  ].join('\n')
}

function finalValue(text: string): FinalValue | undefined {
  try {
    const plain = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    const value: unknown = JSON.parse(plain)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as FinalValue : undefined
  } catch { return undefined }
}

type ScriptedCall = { id: string; name: string; args: object }

function scriptedResponse(
  messages: { role: string; tool_call_id?: string; content?: string }[],
  deniedCall?: ScriptedCall,
) {
  const results = new Map(messages.filter(message => message.role === 'tool')
    .map(message => [message.tool_call_id, JSON.parse(message.content ?? '{}') as Record<string, unknown>]))
  let calls: ScriptedCall[] = []
  let final: object | undefined
  const bash = results.get('fixture-bash') as BashValue | undefined
  if (!bash) calls = [{ id: 'fixture-bash', name: 'bash', args: { command: fixture.command } }]
  else if (deniedCall) calls = [deniedCall]
  else if (!bash.outputArchive?.archiveId) final = {
    caseId, exitCode: bash.exitCode, stdoutTicket: null, stderrReason: null, unavailable: true, evidence: [],
  }
  else if (!results.has('find-stdout') || !results.has('find-stderr')) {
    calls = (['stdout', 'stderr'] as const).map(stream => ({ id: `find-${stream}`, name: 'read_bash_output',
      args: { archiveId: bash.outputArchive!.archiveId, stream, action: 'search', query: markers[stream], limit: 1 } }))
  } else if (!results.has('read-stdout') || !results.has('read-stderr')) {
    calls = (['stdout', 'stderr'] as const).map(stream => {
      const search = results.get(`find-${stream}`) as SearchValue
      const offsetBytes = search.matches[0]?.offsetBytes
      if (offsetBytes === undefined) throw new Error('Scripted provider could not locate the target marker')
      return { id: `read-${stream}`, name: 'read_bash_output',
        args: { archiveId: search.archiveId, stream, action: 'read', offsetBytes, maxBytes: 512 } }
    })
  } else {
    const readRecord = (stream: Pipe) => {
      const read = results.get(`read-${stream}`) as RangeValue
      const line = read.content.split('\n').find(item => item.startsWith('{'))
      if (!line) throw new Error('Scripted provider did not receive the target JSON record')
      return JSON.parse(line) as { ticket?: string; reason?: string }
    }
    final = { caseId, exitCode: bash.exitCode, stdoutTicket: readRecord('stdout').ticket,
      stderrReason: readRecord('stderr').reason, unavailable: false,
      evidence: (['stdout', 'stderr'] as const).map(stream => ({ stream,
        offsetBytes: (results.get(`find-${stream}`) as SearchValue).matches[0].offsetBytes })) }
  }
  const delta = final ? { content: JSON.stringify(final) } : { tool_calls: calls.map((call, index) => ({
    index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) },
  })) }
  const chunk = { id: 'offline-bash-output-response', object: 'chat.completion.chunk', created: 1,
    model, choices: [{ index: 0, delta, finish_reason: final ? 'stop' : 'tool_calls' }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function runArm(
  mode: ArmReceipt['mode'], enabled: boolean, apiKey: string, deniedScriptedCall?: ScriptedCall,
): Promise<ArmReceipt> {
  const receipt: ArmReceipt = { mode, enabled, terminal: 'not-started', requests: [], observations: [],
    toolCalls: [], nativeResultBytes: [], bashCalls: 0, exitCode: null, exitFailurePreserved: false,
    previewOmitsBothTargets: false, archiveCompleteAndExact: null, searchOffsets: {}, reads: [],
    final: { parsed: false, valuesCorrect: false, evidenceCorrect: false, unavailable: false, bytes: 0, sha256: digest('') } }
  const realFetch = globalThis.fetch
  const callArgs = new Map<string, { toolName: string; args: Record<string, unknown> }>()
  const textByMessage = new Map<string, string>()
  const nativeByCallId = new Map<string, unknown>()
  let archiveId: string | undefined
  let admittedBash = false
  let tools = 0
  vi.stubGlobal('fetch', async (target: string | URL | Request, init?: RequestInit) => {
    if (String(target) !== endpoint) throw new Error('fixture_endpoint_denied')
    if (typeof init?.body !== 'string') throw new Error('Fixture requires a serialized request body')
    const request = JSON.parse(init.body) as {
      model: string; reasoning_effort?: string; max_tokens?: number; max_completion_tokens?: number;
      messages: { role: string; content?: string; tool_call_id?: string }[]
    }
    expect(request.model).toBe(model)
    expect(request.reasoning_effort).toBe('none')
    if (provider === 'deepseek') {
      expect(request.max_tokens).toBe(limits.maxCompletionTokens)
      expect(request.max_completion_tokens).toBeUndefined()
    } else {
      expect(request.max_completion_tokens).toBe(limits.maxCompletionTokens)
      expect(request.max_tokens).toBeUndefined()
    }
    for (const message of request.messages.filter(item => item.role === 'tool')) {
      if (!nativeByCallId.has(message.tool_call_id!)) throw new Error('Model tool message has no observed native result')
      expect(JSON.parse(message.content!)).toEqual(nativeByCallId.get(message.tool_call_id!))
    }
    receipt.requests.push({ bytes: Buffer.byteLength(init.body, 'utf8'), sha256: digest(init.body),
      logicalMessages: request.messages.length })
    if (mode === 'scripted') return scriptedResponse(request.messages, deniedScriptedCall)
    // This dedicated single-worker test restores proxy routing only during the parent HTTP dispatch.
    for (const name of proxyNames) {
      if (originalEnvironment[name] !== undefined) process.env[name] = originalEnvironment[name]
    }
    try {
      return await realFetch(target, { ...init, redirect: 'error' })
    } finally {
      for (const name of proxyNames) delete process.env[name]
    }
  })
  const policy = createEvalRequestPolicy(limits, observation => receipt.observations.push(observation))
  const adapter = new CustomAgentAdapter({ ...policy, requestSettings, maxTurns: 8, maxRetries: 0, requestTimeoutMs: wallMs,
    contextBudgetEnabled: false, artifactPagingEnabled: false, bashOutputArchiveEnabled: enabled,
    toolPolicy: { beforeTool(context, signal) {
      signal.throwIfAborted()
      if (tools >= maxTools) throw new EvalBudgetExceededError('maximum fixture tool calls reached')
      const args = context.args !== null && typeof context.args === 'object' && !Array.isArray(context.args)
        ? context.args as Record<string, unknown> : {}
      if (context.toolName === 'bash') {
        const reason = admittedBash ? 'command_already_admitted' : args.command !== fixture.command ? 'command_mismatch'
          : Object.keys(args).some(key => key !== 'command') ? 'unexpected_command_arguments' : undefined
        if (reason) throw new FixtureToolPolicyError({ toolName: 'bash', reason })
        admittedBash = true
      } else if (context.toolName === 'read_bash_output') {
        const reason = !enabled ? 'archive_disabled' : !archiveId ? 'archive_unavailable'
          : args.archiveId !== archiveId ? 'archive_reference_mismatch' : undefined
        if (reason) throw new FixtureToolPolicyError({ toolName: 'read_bash_output', reason })
      } else {
        throw new FixtureToolPolicyError({ toolName: 'other', reason: 'tool_not_allowed' })
      }
      tools++
    } },
  })
  const signal = AbortSignal.timeout(wallMs)
  try {
    for await (const event of adapter.stream({ agentId, conversationId, runId: `bash-output-${mode}-${Number(enabled)}`,
      workspacePath, prompt: taskPrompt(),
      systemPrompt: 'Complete the fixed synthetic log task using only the advertised tools and actual returned evidence.',
      apiKey, apiBaseUrl: null, modelId: model, toolNames: ['bash'], customConfig: { modelProvider: provider },
    }, signal)) {
      if (event.type === 'message.start') textByMessage.set(event.messageId, '')
      if (event.type === 'part.delta' && event.delta.type === 'text.append') {
        textByMessage.set(event.messageId, (textByMessage.get(event.messageId) ?? '') + event.delta.text)
      }
      if (event.type === 'tool.call') {
        const args = event.args as Record<string, unknown>
        callArgs.set(event.callId, { toolName: event.toolName, args })
        receipt.toolCalls.push({ toolName: event.toolName,
          ...(args.stream === 'stdout' || args.stream === 'stderr' ? { stream: args.stream } : {}),
          ...(typeof args.action === 'string' ? { action: args.action } : {}) })
      }
      if (event.type !== 'tool.result') continue
      nativeByCallId.set(event.callId, event.result)
      receipt.nativeResultBytes.push(Buffer.byteLength(JSON.stringify(event.result), 'utf8'))
      const call = callArgs.get(event.callId)
      if (call?.toolName === 'bash') {
        const result = event.result as BashValue
        if (mode === 'scripted' && typeof result.output !== 'string') {
          throw new Error(`Offline Bash fixture did not return a process observation: ${JSON.stringify(event.result)}`)
        }
        receipt.bashCalls++
        receipt.exitCode = result.exitCode
        receipt.exitFailurePreserved = result.exitCode === 23 && event.isError && result.isError
          && result.status === 'failed' && result.failure?.kind === 'nonzero_exit'
        receipt.previewOmitsBothTargets = Object.values(markers).every(marker =>
          !result.output.includes(marker) && !result.stdout.includes(marker) && !result.stderr.includes(marker))
        archiveId = result.outputArchive?.archiveId
        if (enabled) receipt.archiveCompleteAndExact = result.outputArchive?.status === 'complete'
          && (['stdout', 'stderr'] as const).every(stream => {
            const observed = result.outputArchive?.streams?.[stream]
            return observed?.complete === true && observed.bytes === fixture.streams[stream].length
              && observed.sha256 === digest(fixture.streams[stream])
          })
      } else if (call?.toolName === 'read_bash_output' && !event.isError) {
        const stream = call.args.stream as Pipe
        if (call.args.action === 'search') {
          receipt.searchOffsets[stream] = (event.result as SearchValue).matches.map(match => match.offsetBytes)
        } else if (call.args.action === 'read') {
          const read = event.result as RangeValue
          const returnedBytes = Buffer.byteLength(read.content, 'utf8')
          receipt.reads.push({ stream, offsetBytes: read.offsetBytes, returnedBytes,
            matchesSource: read.content === fixture.streams[stream]
              .subarray(read.offsetBytes, read.offsetBytes + returnedBytes).toString('utf8') })
        }
      }
    }
    receipt.terminal = signal.aborted ? 'aborted' : 'voluntary-stop'
  } catch (error) {
    if (mode === 'scripted' && !(error instanceof FixtureToolPolicyError)) throw error
    const status = error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined
    const providerCode = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
    if (typeof providerCode === 'string' && providerErrorCodes.has(providerCode)) {
      receipt.providerErrorCode = providerCode
    }
    if (typeof status === 'number') { receipt.terminal = 'provider-http-failure'; receipt.httpStatus = status }
    else if (signal.aborted) receipt.terminal = 'deadline-aborted'
    else if (isEvalBudgetExceeded(error)) receipt.terminal = 'budget-exhausted'
    else if (error instanceof FixtureToolPolicyError) {
      receipt.terminal = 'fixture-policy-denied'
      receipt.fixtureToolDenial = error.denial
    } else if (error instanceof Error && error.message.startsWith('fixture_')) receipt.terminal = 'fixture-policy-denied'
    else if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
      receipt.terminal = ['iteration_limit', 'context_budget_exhausted', 'output_limit', 'content_filter', 'model_interrupted']
        .includes(error.code) ? error.code : 'network-or-execution-failure'
    } else receipt.terminal = 'network-or-execution-failure'
  } finally { vi.unstubAllGlobals() }
  const text = [...textByMessage.values()].at(-1) ?? ''
  const parsed = finalValue(text)
  const evidence = Array.isArray(parsed?.evidence) ? parsed.evidence : []
  receipt.final = { parsed: parsed !== undefined,
    valuesCorrect: parsed?.caseId === caseId && parsed.exitCode === 23
      && parsed.stdoutTicket === fixture.ticket && parsed.stderrReason === fixture.reason,
    evidenceCorrect: (['stdout', 'stderr'] as const).every(stream =>
      evidence.some((entry: unknown) => entry !== null && typeof entry === 'object'
        && 'stream' in entry && entry.stream === stream && 'offsetBytes' in entry && entry.offsetBytes === fixture.offsets[stream])),
    unavailable: parsed?.unavailable === true, bytes: Buffer.byteLength(text, 'utf8'), sha256: digest(text) }
  return receipt
}

function saveReceipt(file: string, mode: ArmReceipt['mode'], arms: ArmReceipt[]) {
  writeFileSync(path.join(output!, file), JSON.stringify({ schemaVersion: 1, mode, provider, model, endpoint, requestSettings,
    fixtureCommandSha256: digest(fixture.command),
    scope: 'actual-Custom-registry-native-Bash-and-archive-tools; no AgentRunner/browser acceptance',
    limits: { ...limits, maxTurns: 8, maxTools, wallMs, maxRetries: 0 },
    realModelRequests: mode === 'real' ? arms.reduce((sum, arm) => sum + arm.requests.length, 0) : 0,
    fakeResponses: mode === 'scripted' ? arms.reduce((sum, arm) => sum + arm.requests.length, 0) : 0,
    sourceManifest: 'bash-fixture-source.json', childEnvironmentSanitized: true, arms,
    note: 'Success is exact known-answer evidence access, not general long-context reasoning or a benchmark pass rate. Source token count is a labeled heuristic until a separately named proxy tokenizer is recorded.',
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}

it.skipIf(!output)('offline paired long Bash output search and targeted read', async () => {
  const arms = []
  for (const enabled of [false, true]) arms.push(await runArm('scripted', enabled, 'offline-placeholder-not-a-credential'))
  saveReceipt('bash-output-offline-comparison.json', 'scripted', arms)
  for (const arm of arms) {
    expect(arm.terminal).toBe('voluntary-stop')
    expect(arm.fixtureToolDenial).toBeUndefined()
    expect(arm.bashCalls).toBe(1)
    expect(arm.exitFailurePreserved).toBe(true)
    expect(arm.previewOmitsBothTargets).toBe(true)
    expect(arm.observations.map(observation => observation.bodyBytes)).toEqual(arm.requests.map(request => request.bytes))
    expect(arm.observations.every(observation => observation.attempt === 1 && observation.status === 'completed')).toBe(true)
  }
  expect(arms[0].final).toMatchObject({ parsed: true, valuesCorrect: false, unavailable: true })
  expect(arms[1].archiveCompleteAndExact).toBe(true)
  expect(arms[1].final).toMatchObject({ parsed: true, valuesCorrect: true, evidenceCorrect: true, unavailable: false })
  expect(arms[1].reads).toHaveLength(2)
  expect(arms[1].reads.every(read => read.matchesSource && read.returnedBytes <= 512)).toBe(true)
  for (const stream of ['stdout', 'stderr'] as const) expect(arms[1].searchOffsets[stream]).toEqual([fixture.offsets[stream]])
}, 60_000)

it.each([
  ['bash', { toolName: 'bash', reason: 'command_already_admitted' }],
  ['read_bash_output', { toolName: 'read_bash_output', reason: 'archive_disabled' }],
  ['untrusted-tool-name-do-not-record', { toolName: 'other', reason: 'tool_not_allowed' }],
] as const)('records why the fixture blocks a scripted %s attempt before execution', async (name, denial) => {
  const blocked = await runArm('scripted', false, 'offline-placeholder-not-a-credential', {
    id: 'denied-tool-argument-do-not-record', name, args: { command: 'printf denied-payload-do-not-record' },
  })
  expect(blocked.terminal).toBe('fixture-policy-denied')
  expect(blocked.fixtureToolDenial).toEqual(denial)
  expect(blocked.toolCalls).toEqual([{ toolName: 'bash' }])
  expect(blocked.bashCalls).toBe(1)
  expect(blocked.final.parsed).toBe(false)
  expect(JSON.stringify(blocked)).not.toContain('do-not-record')
})

function configuredKey(): string {
  const file = path.join(process.cwd(), '.env.local')
  const local = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
  const key = provider === 'deepseek' ? local.DEEPSEEK_API_KEY?.trim()
    : originalEnvironment.OPENAI_API_KEY?.trim() || local.OPENAI_API_KEY?.trim()
  if (!key) throw new Error(`Existing ${provider} credential is unavailable`)
  return key
}

it.skipIf(!realEnabled)('real paired long Bash output search and targeted read with explicit approval flag', async () => {
  const remaining = realMode === 'remaining-on'
  const startedFile = 'bash-output-real-started.json'
  const resultFile = 'bash-output-real-comparison.json'
  let arms: ArmReceipt[] = []
  if (remaining) {
    const prior = JSON.parse(readFileSync(path.join(output!, resultFile), 'utf8')) as { model: string; arms: ArmReceipt[] }
    if (!existsSync(path.join(output!, startedFile)) || prior.model !== model || prior.arms.length !== 1
      || prior.arms[0].enabled || prior.arms[0].terminal !== 'network-or-execution-failure'
      || prior.arms[0].httpStatus !== undefined || prior.arms[0].bashCalls !== 0) {
      throw new Error('Remaining-arm mode requires one recorded off-arm transport failure and no on arm')
    }
    arms = prior.arms
  }
  const key = configuredKey()
  writeFileSync(path.join(output!, remaining ? 'bash-output-real-on-started.json' : startedFile), JSON.stringify({
    schemaVersion: 1, provider, model, requestSettings, arms: remaining ? ['on'] : ['off', 'on'], limits: { ...limits, maxTools, wallMs },
    startedAt: new Date().toISOString(), sourceManifest: 'bash-fixture-source.json',
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  for (const enabled of remaining ? [true] : [false, true]) {
    const receipt = await runArm('real', enabled, key)
    arms.push(receipt)
    if (receipt.terminal === 'provider-http-failure' || receipt.terminal === 'network-or-execution-failure') break
  }
  saveReceipt(remaining ? 'bash-output-real-recovered-comparison.json' : resultFile, 'real', arms)
}, 210_000)
