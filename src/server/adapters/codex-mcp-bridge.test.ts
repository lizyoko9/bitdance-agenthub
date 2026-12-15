import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod/v4'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (args: unknown) => Promise<unknown>>(),
  connect: vi.fn(),
}))

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: class {
    registerTool(name: string, config: { inputSchema: z.ZodRawShape }, handler: (args: unknown) => Promise<unknown>) {
      mocks.handlers.set(name, args => handler(z.object(config.inputSchema).parse(args)))
    }
    connect = mocks.connect
  },
}))

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }))

describe('Codex AgentHub MCP result bridge', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    mocks.handlers.clear()
    vi.stubEnv('AGENTHUB_INTERNAL_BASE_URL', 'http://127.0.0.1:3000')
    vi.stubEnv('AGENTHUB_INTERNAL_TOOL_TOKEN', 'fixture-token')
    vi.stubEnv('AGENTHUB_CONVERSATION_ID', 'fixture-conversation')
    vi.stubEnv('AGENTHUB_AGENT_ID', 'fixture-agent')
    vi.stubEnv('AGENTHUB_RUN_ID', 'fixture-run')
    vi.stubEnv('AGENTHUB_ALLOWED_TOOLS', 'read_artifact,load_skill')
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await import('../../../scripts/agenthub-codex-mcp.mjs' as string)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it.each([true, false, undefined])('preserves obtained value and error metadata %s', async (isError) => {
    const value = { exitCode: 23, output: 'STATUS: OK\nRESULT: complete\n', status: 'failed' }
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, value, ...(isError === undefined ? {} : { isError }) })))

    await expect(mocks.handlers.get('read_artifact')!({ artifactId: 'fixture' })).resolves.toStrictEqual({
      content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value,
      ...(isError === undefined ? {} : { isError }),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect([...mocks.handlers.keys()]).toEqual(['read_artifact', 'load_skill'])
  })

  it.each([{}, { section: 'index' }, { section: 's1-1234567890abcdef' }])(
    'passes optional Skill sections through the MCP input schema and internal API (%j)',
    async selector => {
      const args = { skillId: 'method', ...selector }
      const value = { id: 'method', instruction: 'Body', ...selector }
      fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, value })))
      await expect(mocks.handlers.get('load_skill')!(args)).resolves.toMatchObject({ structuredContent: value })
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({ toolName: 'load_skill', args })
    },
  )

  it('keeps string content and omitted metadata unchanged', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, value: 'fixture text' })))

    await expect(mocks.handlers.get('read_artifact')!({ artifactId: 'fixture' })).resolves.toStrictEqual({
      content: [{ type: 'text', text: JSON.stringify('fixture text') }], structuredContent: undefined,
    })
  })

  it.each([200, 503])('keeps API and HTTP failures on the existing error path with status %s', async (status) => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: false, error: 'fixture unavailable' }), { status }))

    await expect(mocks.handlers.get('read_artifact')!({ artifactId: 'fixture' })).resolves.toEqual({
      content: [{ type: 'text', text: 'Error: fixture unavailable' }], isError: true,
    })
  })
})
