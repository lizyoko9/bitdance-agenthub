import { expect, test, type Page } from '@playwright/test'

import type { MessagePart, MessageRecord, StreamEvent } from '../src/shared/types'

const conversationId = 'conv_fold'
const title = '执行记录折叠测试'
const agentId = 'ag_frontend'
const runId = 'run_frontend'
const otherAgent = 'ag_backend'

function message(id: string, parts: MessagePart[], overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    id, conversationId, runId, role: 'agent', agentId, status: 'complete', usage: null,
    createdAt: 1, mentionedAgentIds: [], parentMessageId: null, parts, ...overrides,
  }
}

function call(callId: string, isError = false): MessagePart[] {
  return [
    { type: 'tool_use', toolName: 'bash', callId, args: { command: `echo ${callId}` } },
    { type: 'tool_result', callId, result: { output: `output-${callId}`, exitCode: isError ? 1 : 0 }, isError },
  ]
}

async function openConversation(page: Page) {
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.locator('aside').getByText(title, { exact: true }).first().click()
}

async function history(page: Page, rows: MessageRecord[], stream?: Promise<StreamEvent[]>) {
  const messages = rows.map((row, i) => ({ ...row, createdAt: i + 1 }))
  const agents = [agentId, otherAgent].map((id, index) => ({
    id, name: index ? '后端工程师' : '前端工程师', avatar: index ? '后' : '前',
    adapterName: 'custom', toolNames: [], isOrchestrator: false, capabilities: [], skillIds: [],
  }))
  await page.route('**/api/agents', route => route.fulfill({ json: { agents } }))
  await page.route('**/api/conversations', route => route.fulfill({ json: { conversations: [{
    id: conversationId, title, mode: 'group', agentIds: [agentId, otherAgent], archived: false,
    workspaceMode: 'sandbox', pinnedMessageIds: [], bookmarkedMessageIds: [], pinnedAt: null,
    fsWriteApprovalMode: 'review', createdAt: 1, updatedAt: 2,
  }] } }))
  await page.route('**/api/conversations/*/pending-*', route => route.fulfill({ json: {
    pendingWrites: [], pendingSkillInstalls: [], pendingQuestions: [], pendingCommands: [], pendingDispatchPlans: [],
  } }))
  await page.route('**/messages/history**', route => route.fulfill({ json: {
    messages, eventId: 'test-10', olderCursor: null, newerCursor: null,
    latestAgentMessageId: messages.findLast(m => m.role === 'agent')?.id ?? null,
    latestUserMessageId: messages.findLast(m => m.role === 'user')?.id ?? null,
    activeRuns: stream ? [{ id: runId, agentId, conversationId, status: 'running', triggerMessageId: 'request',
      startedAt: 1, finishedAt: null, error: null, usage: null, parentRunId: null }] : [],
  } }))
  await page.route('**/api/stream**', async route => {
    if (!stream || new URL(route.request().url()).searchParams.has('lastEventId')) {
      return route.fulfill({ status: 204 })
    }
    const events = await stream
    await route.fulfill({ contentType: 'text/event-stream',
      body: events.map((event, i) => `id: test-${11 + i}\ndata: ${JSON.stringify(event)}\n\n`).join('') })
  })
  await openConversation(page)
}

test('同一轮连续思考与工具只占一行，失败可见，展开可核对每条原始记录', async ({ page }) => {
  await history(page, [
    message('start', [{ type: 'thinking', content: '先检查目录结构' }, ...call('first')]),
    message('middle', [{ type: 'thinking', content: '再检查依赖' }]),
    message('end', call('second', true)),
    message('answer', [{ type: 'text', content: '依赖检查失败。' }]),
  ])
  const toggle = page.getByTestId('execution-toggle')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(toggle).toContainText('2 项操作')
  await expect(toggle).toContainText('1 项失败')
  await expect(page.getByText('依赖检查失败。')).toBeVisible()
  await expect(page.getByText('先检查目录结构')).toBeHidden()
  await expect(page.getByTitle('展开工具调用详情')).toHaveCount(0)
  await toggle.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('先检查目录结构')).toBeVisible()
  await expect(page.getByText('再检查依赖')).toBeVisible()
  await expect(page.getByTitle('展开工具调用详情')).toHaveCount(2)
  await page.getByTitle('展开工具调用详情').last().click()
  await expect(page.getByTitle('隐藏工具调用详情')).toContainText('output-second')
  await toggle.click()
  await expect(page.getByText('再检查依赖')).toBeHidden()
  await expect(page.getByText('依赖检查失败。')).toBeVisible()
})

test('正文、用户补充、不同 Agent 和不同 Run 分隔执行记录', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1440 })
  const supplement = { type: 'text', content: '请跳过本地部署', steering: { runId, status: 'sent' } } as const
  await history(page, [
    message('a', [...call('a1'), ...call('a2'), { type: 'text', content: '后端检查完成' }, ...call('b1'), ...call('b2')]),
    message('user', [supplement], { role: 'user', agentId: null }),
    message('c', [...call('c1'), ...call('c2')]),
    message('d', [...call('d1'), ...call('d2')], { agentId: otherAgent }),
    message('e', [...call('e1'), ...call('e2')], { agentId: otherAgent, runId: 'next_run' }),
  ])
  const toggles = page.getByTestId('execution-toggle')
  await expect(toggles).toHaveCount(5)
  await expect(toggles.filter({ hasText: '2 项操作' })).toHaveCount(5)
  await expect(page.getByText('后端检查完成')).toBeVisible()
  await expect(page.getByText('请跳过本地部署')).toBeVisible()
  await toggles.nth(2).click()
  await expect(page.getByTitle('展开工具调用详情')).toHaveCount(2)
  await expect(page.getByTitle('展开工具调用详情').first()).toContainText('echo c1')
})

test('刷新后引用跳转能展开折叠组并定位到原消息', async ({ page }) => {
  await history(page, [
    ...Array.from({ length: 12 }, (_, i) => message(`step-${i}`, call(`step-${i}`))),
    message('reply', [{ type: 'text', content: '这里为什么要读文件？' }],
      { role: 'user', agentId: null, runId: null, parentMessageId: 'step-8' }),
  ])
  const toggle = page.getByTestId('execution-toggle')
  await expect(toggle).toContainText('12 项操作')
  await page.reload()
  await page.locator('aside').getByText(title, { exact: true }).first().click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await page.getByText('回复 前端工程师').click()
  const target = page.locator('#message-step-8')
  await expect(target).toContainText('echo step-8')
  await expect(target).toBeInViewport()
  // The first row is virtualized away when the target is far below it.
  const viewport = page.getByTestId('message-history-viewport').locator('xpath=ancestor::*[@data-slot="scroll-area-viewport"][1]')
  await viewport.evaluate(node => { node.scrollTop = 0 })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await toggle.click()
  await expect(page.getByText('这里为什么要读文件？')).toBeInViewport()
})

test('流式追加调用后展开状态保留，失败数随真实工具结果更新', async ({ page }) => {
  let send!: (events: StreamEvent[]) => void
  const stream = new Promise<StreamEvent[]>(resolve => { send = resolve })
  await history(page, [
    message('progress', [{ type: 'thinking', content: '检查入口' }, ...call('initial'),
      { type: 'tool_use', callId: 'next', toolName: 'bash', args: { command: 'echo next' } }], { status: 'streaming' }),
  ], stream)
  const toggle = page.getByTestId('execution-toggle')
  await expect(toggle).toContainText('2 项操作')
  await expect(toggle).toContainText('正在执行命令')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const base = { conversationId, messageId: 'more' }
  send([
    { type: 'tool.result', conversationId, timestamp: 11, messageId: 'progress', callId: 'next',
      isError: false, result: { exitCode: 0, output: 'output-next' } },
    { type: 'message.end', conversationId, timestamp: 12, messageId: 'progress' },
    { type: 'message.start', ...base, timestamp: 13, agentId, runId },
    { type: 'part.start', ...base, timestamp: 14, partIndex: 0, part: { type: 'thinking', content: '' } },
    { type: 'part.delta', ...base, timestamp: 15, partIndex: 0, delta: { type: 'thinking.append', text: '继续验证入口' } },
    { type: 'tool.call', ...base, timestamp: 16, callId: 'final', toolName: 'bash', args: { command: 'echo final' } },
    { type: 'tool.result', ...base, timestamp: 17, callId: 'final', isError: true, result: { exitCode: 1, output: 'failed-final' } },
    { type: 'message.end', ...base, timestamp: 18 },
    { type: 'run.end', conversationId, timestamp: 19, runId, status: 'complete' },
  ])
  await expect(toggle).toContainText('3 项操作')
  await expect(toggle).toContainText('1 项失败')
  await expect(toggle).not.toContainText('正在执行命令')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('继续验证入口')).toBeVisible()
  await expect(page.getByTitle('展开工具调用详情')).toHaveCount(3)
})

test('末尾等待回复不留空白气泡，展开保留首行，收起后跟随流式正文', async ({ page }) => {
  let send!: (events: StreamEvent[]) => void
  const stream = new Promise<StreamEvent[]>(resolve => { send = resolve })
  await history(page, [
    ...Array.from({ length: 12 }, (_, i) => message(`task-${i}`, call(`task-${i}`))),
    message('answer', [], { status: 'streaming' }),
  ], stream)
  const toggle = page.getByTestId('execution-toggle')
  await expect(toggle).toContainText('12 项操作')
  await expect(toggle).toContainText('等待回复')
  await expect(page.locator('#message-answer')).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByText('echo task-0', { exact: true })).toBeInViewport()
  await expect(toggle).toBeInViewport()
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('#message-answer')).toHaveCount(0)

  const base = { conversationId, messageId: 'answer', partIndex: 0 }
  const text = '逐项复查完成。\n\n'.repeat(45) + '所有检查都已完成。'
  send([
    { type: 'part.start', ...base, timestamp: 14, part: { type: 'text', content: '' } },
    { type: 'part.delta', ...base, timestamp: 15, delta: { type: 'text.append', text } },
  ])
  const reply = page.locator('#message-answer')
  await expect(reply.getByText('所有检查都已完成。', { exact: true })).toBeInViewport()
  await expect(reply.getByText('逐项复查完成。', { exact: true }).first()).not.toBeInViewport()
})
