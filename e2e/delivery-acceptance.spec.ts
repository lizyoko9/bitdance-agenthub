import { expect, test } from '@playwright/test'

import type { MessageRecord, StreamEvent } from '../src/shared/types'

const agentId = 'agent-file-checks'
const conversationId = 'conversation-file-checks'
const title = '文件交付测试'
const draft = '请生成 output/summary.md、output/report.json 和 output/details.txt'

test('普通发送不选交付规则，文件检查显示在实时消息和刷新后的历史里', async ({ page }) => {
  const posts: Record<string, unknown>[] = []
  let catalogReads = 0
  let hydratedResults = 0
  let result: MessageRecord | null = null
  let emitResult!: (event: StreamEvent) => void
  const resultEvent = new Promise<StreamEvent>((resolve) => { emitResult = resolve })
  let completedStream = false

  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/delivery-validation')) catalogReads++
  })
  await page.route('**/api/agents', (route) => route.fulfill({ json: { agents: [{
    id: agentId, name: '文件检查 Agent', avatar: 'F', description: '', capabilities: [],
    systemPrompt: '', adapterName: 'custom', toolNames: [], skillIds: [], isBuiltin: false,
    isOrchestrator: false, createdAt: 1,
  }] } }))
  await page.route('**/api/conversations', (route) => route.fulfill({ json: { conversations: [{
    id: conversationId, title, mode: 'single', agentIds: [agentId], archived: false,
    pinnedMessageIds: [], bookmarkedMessageIds: [], pinnedAt: null, fsWriteApprovalMode: 'review',
    workspaceMode: 'sandbox', workspaceBoundPath: null, createdAt: 1, updatedAt: 2,
  }] } }))
  await page.route('**/api/stream**', async (route) => {
    if (completedStream) {
      await route.fulfill({ status: 204 })
      return
    }
    const event = await resultEvent
    completedStream = true
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `id: 1\ndata: ${JSON.stringify(event)}\n\n`,
    })
  })
  await page.route('**/api/conversations/*/messages/history', async (route) => {
    if (result) hydratedResults++
    await route.fulfill({ json: {
      messages: result ? [result] : [],
      eventId: '1',
      olderCursor: null,
      newerCursor: null,
      latestUserMessageId: null,
      latestAgentMessageId: null,
    } })
  })
  await page.route('**/api/conversations/*/messages', async (route) => {
    const req = route.request()
    if (req.method() !== 'POST') {
      await route.fallback()
      return
    }
    const body = req.postDataJSON() as Record<string, unknown>
    posts.push(body)
    const messageId = `user-message-${posts.length}`
    const runId = `run-${posts.length}`
    if (posts.length === 1) {
      result = {
        id: 'system-file-checks',
        conversationId,
        role: 'system',
        agentId: null,
        parts: [{
          type: 'file_delivery_checks',
          checks: [
            { path: 'output/summary.md', format: 'markdown', status: 'pass' },
            {
              path: 'output/report.json', format: 'json', status: 'fail', formatStatus: 'pass',
              evidence: { intent: 'update', change: 'changed', write: 'verified' },
              requirements: [{
                requirement: 'week 必须等于 2026-W48', status: 'fail', location: '$.week',
                expected: '"2026-W48"', observed: '"2026-W47"',
              }],
            },
            { path: 'output/details.txt', format: 'text', status: 'unverified', reason: '文件在检查期间发生变化。' },
            {
              path: 'output/check.json', format: 'json', status: 'pass', formatStatus: 'pass',
              evidence: { intent: 'verify', change: 'not_required', write: 'not_required' },
            },
          ],
        }],
        status: 'complete',
        parentMessageId: messageId,
        mentionedAgentIds: [],
        runId,
        usage: null,
        createdAt: 1_800_000_000_100,
      }
      await route.fulfill({ status: 202, json: { messageId, runIds: [runId] } })
      emitResult({ type: 'message.added', conversationId, timestamp: result.createdAt, message: result })
      return
    }
    await route.fulfill({ status: 202, json: { messageId, runIds: [runId] } })
  })

  await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/api/agents' && response.ok()),
    page.goto('/', { waitUntil: 'domcontentloaded' }),
  ])
  await page.locator('aside').getByText(title, { exact: true }).first().click()

  for (const name of ['交付校验', '会话记忆', '候选 Skill', '更多操作', '完成时验收']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  }

  const composer = page.getByTestId('composer-input')
  const send = page.getByTestId('composer-send')
  await composer.fill(draft)
  await send.click()
  const files = page.getByRole('region', { name: '交付文件检查' })
  await expect(files.getByRole('listitem').filter({ hasText: 'output/summary.md' })).toContainText('Markdown · 格式检查通过')
  const report = files.getByRole('listitem').filter({ hasText: 'output/report.json' })
  await expect(report).toContainText('交付检查失败')
  await expect(report).toContainText('本轮写入已核实')
  await expect(report).toContainText('JSON · 格式检查通过')
  await expect(report.getByRole('list', { name: '内容要求' })).toContainText('不满足 · week 必须等于 2026-W48')
  await expect(report).toContainText('$.week')
  await expect(report).toContainText('预期 "2026-W48"')
  await expect(report).toContainText('实际 "2026-W47"')
  await expect(files.getByRole('listitem').filter({ hasText: 'output/details.txt' })).toContainText('文本 · 格式未验证')
  const verification = files.getByRole('listitem').filter({ hasText: 'output/check.json' })
  await expect(verification).toContainText('核查现有文件')
  await expect(verification).toContainText('核查通过')
  await expect(verification.getByText('本轮写入已核实', { exact: true })).toHaveCount(0)
  expect(hydratedResults).toBe(0)

  await composer.fill('继续讨论交付物的用途')
  await send.click()
  await expect.poll(() => posts.length).toBe(2)
  for (const post of posts) expect(post).not.toHaveProperty('deliveryValidationRevisionId')

  await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/api/conversations' && response.ok()),
    page.reload({ waitUntil: 'domcontentloaded' }),
  ])
  await page.locator('aside').getByText(title, { exact: true }).first().click()
  await expect(report).toContainText('实际 "2026-W47"')
  expect(hydratedResults).toBeGreaterThan(0)
  expect(catalogReads).toBe(0)
})
