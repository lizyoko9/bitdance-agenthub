import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { ArtifactContent } from '@/shared/types'
import type { ToolContext, ToolResult } from './types'

type PagedValue = {
  id: string
  type: string
  version: number
  page: {
    encoding: string
    sha256: string
    totalBytes: number
    offsetBytes: number
    nextOffsetBytes: number | null
    contentChunk: string
  }
}

let directory: string
let client: typeof import('@/db/client')
let tool: typeof import('./read-artifact').readArtifactTool
let artifactService: typeof import('../artifact-service')
let CustomAgentAdapter: typeof import('../adapters/custom-agent-adapter').CustomAgentAdapter
let agentId: string
let conversationId: string
let otherConversationId: string
let serial = 0
const sha256 = (source: string) => createHash('sha256').update(source).digest('hex')
const document = (content: string): ArtifactContent => ({ type: 'document', format: 'markdown', content })

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), 'agenthub-artifact-page-'))
  vi.stubEnv('AGENTHUB_DATA_DIR', directory)
  const [{ createCustomAgent }, { createConversation }] = await Promise.all([
    import('../agent-service'), import('../conversation-service'),
  ])
  ;[client, { readArtifactTool: tool }, artifactService, { CustomAgentAdapter }] = await Promise.all([
    import('@/db/client'), import('./read-artifact'), import('../artifact-service'),
    import('../adapters/custom-agent-adapter'),
  ])
  const agent = await createCustomAgent({
    name: 'Offline artifact reader', avatar: 'R', description: 'Synthetic page tests', capabilities: [],
    systemPrompt: 'Read the referenced artifact.', modelProvider: 'openai', modelId: 'offline-artifact-pages',
    toolNames: ['read_artifact'], skillIds: [], apiKey: 'offline-placeholder-not-a-credential',
  })
  agentId = agent.id
  conversationId = (await createConversation({ mode: 'single', agentIds: [agentId] })).id
  otherConversationId = (await createConversation({ mode: 'single', agentIds: [agentId] })).id
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

afterAll(() => {
  client?.sqlite.close()
  vi.unstubAllEnvs()
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function context(enabled = false, signal = new AbortController().signal): ToolContext {
  return { conversationId, agentId, runId: 'artifact-page-test', workspacePath: directory,
    abortSignal: signal, artifactPagingEnabled: enabled }
}

async function createArtifact(content: ArtifactContent) {
  const row = { id: `art_page_${++serial}`, conversationId, type: content.type,
    title: 'Synthetic artifact 中文', content, version: 1,
    parentArtifactId: null, createdByAgentId: agentId, createdAt: Date.now() }
  await client.db.insert(client.schema.artifacts).values(row)
  const saved = await client.db.query.artifacts.findFirst({ where: eq(client.schema.artifacts.id, row.id) })
  if (!saved) throw new Error('Synthetic artifact did not persist')
  return saved
}

function obtainedPage(result: ToolResult): PagedValue {
  expect(result).toMatchObject({ ok: true })
  if (!result.ok) throw new Error(result.error)
  expect(result.value).toMatchObject({ page: { encoding: 'utf8-json', sha256: expect.any(String),
    totalBytes: expect.any(Number), offsetBytes: expect.any(Number), contentChunk: expect.any(String) } })
  expect(result.value).not.toHaveProperty('content')
  return result.value as PagedValue
}

function expectUnavailable(result: ToolResult) {
  expect(result.ok).toBe(false)
  expect(result).not.toHaveProperty('value')
}

describe('read_artifact scoped UTF-8 pages', () => {
  it('retains the exact legacy result when disabled or within the automatic threshold', async () => {
    const small = await createArtifact(document('A small document.'))
    const large = await createArtifact(document('x'.repeat(20_000)))
    const overhead = Buffer.byteLength(JSON.stringify(document('')), 'utf8')
    const exact = await createArtifact(document('x'.repeat(16_384 - overhead)))
    for (const [artifact, enabled] of [[small, false], [small, true], [exact, true], [large, false]] as const) {
      expect(await tool.handler({ artifactId: artifact.id }, context(enabled))).toEqual({ ok: true, value: {
        id: artifact.id, type: artifact.type, title: artifact.title, content: artifact.content, version: artifact.version,
      } })
    }
    const first = obtainedPage(await tool.handler({ artifactId: large.id }, context(true)))
    expect(Buffer.byteLength(first.page.contentChunk, 'utf8')).toBe(16_384)
    expect(first.page.offsetBytes).toBe(0)
    expect(first.page.nextOffsetBytes).toBe(16_384)
  })

  it.each([
    document('ASCII "quote" \\ path\n'.repeat(8)),
    document('A中😀Z\n'.repeat(24)),
    { type: 'web_app', files: { 'index.html': '<p>中文😀</p>', 'a.js': 'const x="\\n"' }, entry: 'index.html' } as ArtifactContent,
    { type: 'image', url: 'data:image/png;base64,SYNTHETIC', alt: '图片😀' } as ArtifactContent,
  ])('reconstructs exact persisted JSON from bounded literal UTF-8 chunks %#', async content => {
    const artifact = await createArtifact(content)
    const source = JSON.stringify(artifact.content)
    const expected = Buffer.from(source, 'utf8')
    let offsetBytes = 0
    const chunks: string[] = []
    for (;;) {
      const result = obtainedPage(await tool.handler({ artifactId: artifact.id, page: {
        offsetBytes, maxBytes: 7, ...(offsetBytes > 0 ? { expectedSha256: sha256(source) } : {}),
      } }, context(false)))
      expect(result).toMatchObject({ id: artifact.id, type: artifact.type, version: artifact.version })
      expect(result.page.sha256).toBe(sha256(source))
      expect(result.page.totalBytes).toBe(expected.length)
      expect(result.page.offsetBytes).toBe(offsetBytes)
      const raw = Buffer.from(result.page.contentChunk, 'utf8')
      expect(raw.length).toBeLessThanOrEqual(7)
      expect(raw.equals(expected.subarray(offsetBytes, offsetBytes + raw.length))).toBe(true)
      expect(result.page.contentChunk).not.toContain('\uFFFD')
      chunks.push(result.page.contentChunk)
      if (result.page.nextOffsetBytes === null) break
      expect(result.page.nextOffsetBytes).toBe(offsetBytes + raw.length)
      expect(result.page.nextOffsetBytes).toBeGreaterThan(offsetBytes)
      offsetBytes = result.page.nextOffsetBytes
    }
    expect(Buffer.from(chunks.join(''), 'utf8').equals(expected)).toBe(true)
    expect(JSON.parse(chunks.join(''))).toEqual(artifact.content)
    const eof = obtainedPage(await tool.handler({ artifactId: artifact.id,
      page: { offsetBytes: expected.length, expectedSha256: sha256(source) } }, context()))
    expect(eof.page).toMatchObject({ contentChunk: '', nextOffsetBytes: null, offsetBytes: expected.length })
  })

  it('rejects offsets inside code points and ends a page before a split character', async () => {
    const artifact = await createArtifact(document('A中😀Z'))
    const source = JSON.stringify(artifact.content)
    const chinese = Buffer.byteLength(source.slice(0, source.indexOf('中')), 'utf8')
    const emoji = chinese + 3
    const digest = sha256(source)
    for (const offsetBytes of [chinese + 1, chinese + 2, emoji + 1, emoji + 2, emoji + 3]) {
      expectUnavailable(await tool.handler({ artifactId: artifact.id,
        page: { offsetBytes, maxBytes: 4, expectedSha256: digest } }, context()))
    }
    const chinesePage = obtainedPage(await tool.handler({ artifactId: artifact.id,
      page: { offsetBytes: chinese, maxBytes: 4, expectedSha256: digest } }, context()))
    expect(chinesePage.page).toMatchObject({ contentChunk: '中', nextOffsetBytes: emoji })
    const emojiPage = obtainedPage(await tool.handler({ artifactId: artifact.id,
      page: { offsetBytes: emoji, maxBytes: 4, expectedSha256: digest } }, context()))
    expect(emojiPage.page).toMatchObject({ contentChunk: '😀', nextOffsetBytes: emoji + 4 })
  })

  it('keeps the literal stored JSON whitespace, key order and escapes instead of reserializing it', async () => {
    const artifact = await createArtifact(document('中 text😀'))
    const source = ' { "content" : "\\u4e2d text😀", "format" : "markdown", "type" : "document" }\n'
    client.sqlite.prepare('UPDATE artifacts SET content = ? WHERE id = ?').run(source, artifact.id)
    let offsetBytes = 0
    let reconstructed = ''
    do {
      const result = obtainedPage(await tool.handler({ artifactId: artifact.id, page: {
        offsetBytes, maxBytes: 7, expectedSha256: sha256(source),
      } }, context()))
      expect(result.page.sha256).toBe(sha256(source))
      reconstructed += result.page.contentChunk
      if (result.page.nextOffsetBytes === null) break
      offsetBytes = result.page.nextOffsetBytes
    } while (offsetBytes < Buffer.byteLength(source, 'utf8'))
    expect(reconstructed).toBe(source)
    expect(JSON.parse(reconstructed)).toEqual(artifact.content)
  })

  it('rejects invalid page shapes, bounds, missing continuation digest and stale content', async () => {
    const artifact = await createArtifact(document('Original content 中文'))
    const source = JSON.stringify(artifact.content)
    for (const page of [
      { maxBytes: 3 }, { maxBytes: 16_385 }, { maxBytes: 4.5 }, { maxBytes: '4' },
      { offsetBytes: -1 }, { offsetBytes: 0.5 }, { offsetBytes: Number.MAX_SAFE_INTEGER + 1 },
      { offsetBytes: 4 }, { offsetBytes: Buffer.byteLength(source) + 1, expectedSha256: sha256(source) },
      { expectedSha256: 'not-a-sha256' }, { offsetBytes: 0, maxBytes: 4, unknown: true },
      { expectedSha256: '0'.repeat(64) },
    ]) expectUnavailable(await tool.handler({ artifactId: artifact.id, page }, context()))
    await client.db.update(client.schema.artifacts).set({ content: document('Changed content') })
      .where(eq(client.schema.artifacts.id, artifact.id))
    expectUnavailable(await tool.handler({ artifactId: artifact.id,
      page: { offsetBytes: 4, expectedSha256: sha256(source) } }, context()))
  })

  it('resumes the old immutable artifact ID after a sibling version and refuses deletion or wrong scope', async () => {
    const artifact = await createArtifact(document('Version one 中文😀'.repeat(50)))
    const source = JSON.stringify(artifact.content)
    const first = obtainedPage(await tool.handler({ artifactId: artifact.id, page: { maxBytes: 16 } }, context()))
    const updated = await artifactService.createArtifactVersion(artifact.id, { content: 'Version two' })
    if (!updated.ok) throw new Error(updated.error)
    const continuation = { offsetBytes: first.page.nextOffsetBytes!, expectedSha256: first.page.sha256 }
    const oldPage = obtainedPage(await tool.handler({ artifactId: artifact.id, page: continuation }, context()))
    expect(oldPage.version).toBe(1)
    expect(oldPage.page.sha256).toBe(sha256(source))
    expectUnavailable(await tool.handler({ artifactId: updated.artifact.id, page: continuation }, context()))
    for (const page of [undefined, {}]) {
      const result = await tool.handler({ artifactId: artifact.id, ...(page ? { page } : {}) },
        { ...context(true), conversationId: otherConversationId })
      expectUnavailable(result)
      expect(JSON.stringify(result)).not.toContain('Version one')
    }
    await artifactService.deleteArtifact(artifact.id)
    expectUnavailable(await tool.handler({ artifactId: artifact.id, page: continuation }, context()))
  })

  it('checks cancellation before lookup and again while lookup is pending', async () => {
    const artifact = await createArtifact(document('Do not disclose after cancellation'))
    const controller = new AbortController()
    controller.abort()
    const lookup = vi.spyOn(client.db, 'select')
    expectUnavailable(await tool.handler({ artifactId: artifact.id, page: {} }, context(true, controller.signal)))
    expect(lookup).not.toHaveBeenCalled()
    lookup.mockRestore()
    const pendingController = new AbortController()
    let cancellationChecks = 0
    vi.spyOn(pendingController.signal, 'aborted', 'get').mockImplementation(() => {
      if (++cancellationChecks === 2) pendingController.abort()
      return cancellationChecks >= 2
    })
    const result = await tool.handler({ artifactId: artifact.id, page: {} }, context(true, pendingController.signal))
    expectUnavailable(result)
    expect(cancellationChecks).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(result)).not.toContain('Do not disclose')
  })

  it('compares full and paged reads through actual Custom tool dispatch with only a fake provider', async () => {
    const artifact = await createArtifact(document('正文中文😀 "quoted" \\ path\n'.repeat(3_000)))
    const source = JSON.stringify(artifact.content)
    const receipts: Record<string, unknown>[] = []
    vi.stubEnv('AGENTHUB_CUSTOM_ARTIFACT_PAGING', 'on')
    for (const enabled of [false, true]) {
      const requests: { bytes: number; toolResults: number; latestResultBytes: number }[] = []
      const native: { value: unknown; bytes: number }[] = []
      const chunks: string[] = []
      const attempts: number[] = []
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (target, init) => {
        expect(String(target)).toBe('https://api.openai.com/v1/chat/completions')
        expect(typeof init?.body).toBe('string')
        const body = init?.body as string
        const parsed = JSON.parse(body) as { messages: { role: string; content?: string; tool_call_id?: string }[] }
        const toolMessages = parsed.messages.filter(message => message.role === 'tool')
        expect(toolMessages).toHaveLength(native.length)
        for (const [index, message] of toolMessages.entries()) {
          expect(message.tool_call_id).toBe(`artifact-read-${index + 1}`)
          expect(JSON.parse(message.content!)).toEqual(native[index].value)
        }
        requests.push({ bytes: Buffer.byteLength(body, 'utf8'), toolResults: toolMessages.length,
          latestResultBytes: toolMessages.length ? Buffer.byteLength(toolMessages.at(-1)!.content!, 'utf8') : 0 })
        let args: Record<string, unknown> | undefined
        if (native.length === 0) args = { artifactId: artifact.id }
        else if (enabled) {
          const previous = native.at(-1)!.value as PagedValue
          if (previous.page.nextOffsetBytes !== null) args = { artifactId: artifact.id, page: {
            offsetBytes: previous.page.nextOffsetBytes, expectedSha256: previous.page.sha256,
          } }
        }
        const delta = args ? { tool_calls: [{ index: 0, id: `artifact-read-${native.length + 1}`,
          type: 'function', function: { name: 'read_artifact', arguments: JSON.stringify(args) } }] }
          : { content: 'Offline artifact read finished.' }
        const response = { id: 'offline-artifact-response', object: 'chat.completion.chunk', created: 1,
          model: 'offline-artifact-pages', choices: [{ index: 0, delta, finish_reason: args ? 'tool_calls' : 'stop' }] }
        return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      })
      vi.stubGlobal('fetch', fetchMock)
      const adapter = new CustomAgentAdapter({ maxTurns: 32, maxRetries: 0,
        contextBudgetEnabled: false, ...(enabled ? {} : { artifactPagingEnabled: false }),
        requestPolicy: { beforeRequest: (_context, bytes) => { attempts.push(bytes); return attempts.length },
          observe: observation => expect(observation.attempt).toBe(1) },
      })
      const eventTypes: string[] = []
      for await (const event of adapter.stream({ agentId, conversationId, runId: `artifact-compare-${Number(enabled)}`,
        prompt: `Read artifact ${artifact.id} completely.`, systemPrompt: 'Use read_artifact to inspect the synthetic artifact.',
        workspacePath: directory, apiKey: 'offline-placeholder-not-a-credential', apiBaseUrl: null,
        modelId: 'offline-artifact-pages', toolNames: ['read_artifact'],
        customConfig: { modelProvider: 'openai' },
      }, new AbortController().signal)) {
        eventTypes.push(event.type)
        if (event.type !== 'tool.result') continue
        expect(event.isError).toBe(false)
        native.push({ value: event.result, bytes: Buffer.byteLength(JSON.stringify(event.result), 'utf8') })
        if (enabled) {
          const page = obtainedPage({ ok: true, value: event.result })
          expect(page.page.sha256).toBe(sha256(source))
          expect(page.page.offsetBytes).toBe(Buffer.byteLength(chunks.join(''), 'utf8'))
          expect(Buffer.byteLength(page.page.contentChunk, 'utf8')).toBeLessThanOrEqual(16_384)
          chunks.push(page.page.contentChunk)
        } else expect(event.result).toEqual({ id: artifact.id, type: artifact.type, title: artifact.title,
          content: artifact.content, version: artifact.version })
      }
      expect(attempts).toEqual(requests.map(request => request.bytes))
      expect(fetchMock).toHaveBeenCalledTimes(native.length + 1)
      expect(eventTypes.at(-1)).toBe('run.usage')
      if (enabled) expect(chunks.join('')).toBe(source)
      receipts.push({ enabled, sourceBytes: Buffer.byteLength(source, 'utf8'), sourceSha256: sha256(source),
        configuration: enabled ? 'environment-on-without-constructor-override' : 'constructor-off-overrides-environment-on',
        adapterTerminal: 'returned-after-scripted-stop', requests, rawNativeResultBytes: native.map(result => result.bytes),
        fakeProviderRequests: fetchMock.mock.calls.length, continuedDigestMatched: enabled,
        reconstructedSource: enabled, modelRequests: 0, networkRequests: 0 })
    }
    const off = receipts[0] as { requests: { bytes: number }[]; rawNativeResultBytes: number[] }
    const on = receipts[1] as { requests: { bytes: number }[]; rawNativeResultBytes: number[] }
    expect(on.rawNativeResultBytes[0]).toBeLessThan(off.rawNativeResultBytes[0])
    expect(on.requests[1].bytes).toBeLessThan(off.requests[1].bytes)
    const saved = await client.db.query.artifacts.findFirst({ where: eq(client.schema.artifacts.id, artifact.id) })
    expect(saved?.content).toEqual(artifact.content)
    const out = process.env.AGENTHUB_CONTEXT_MEMORY_OUT
    if (out) {
      mkdirSync(out, { recursive: true })
      writeFileSync(path.join(out, 'artifact-page-comparison.json'), JSON.stringify({ schemaVersion: 1,
        scope: 'offline-Custom-native-tool-paging', receipts,
        note: 'Adapter and real registry/tool/SQLite source; no AgentRunner or browser acceptance. First-page raw size excludes JSON escaping/envelope. All-pages requests cost extra turns.',
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    }
  })
})
