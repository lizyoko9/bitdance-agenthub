import { expect, test } from '@playwright/test'

test('长计划可展开，修改意见只提交给待审计划，网络失败后保留草稿', async ({ page }) => {
  const conversationId = 'conv_plan'
  const runId = 'run_plan'
  const agentId = 'ag_orchestrator'
  const title = '刷题应用开发'
  const feedback = '先完成后端测试，再开始做前端'
  const requests: unknown[] = []
  const agents = ['Orchestrator', '前端工程师', '代码工程师'].map((name, i) => ({
    id: i ? 'ag_' + i : agentId, name, avatar: name.slice(0, 1), description: '', capabilities: [],
    systemPrompt: '', adapterName: 'mock', toolNames: [], skillIds: [], isBuiltin: true,
    isOrchestrator: i === 0, createdAt: 1,
  }))
  await page.route('**/api/agents', route => route.fulfill({ json: { agents } }))
  await page.route('**/api/conversations', route => route.fulfill({ json: { conversations: [{
    id: conversationId, title, mode: 'group', agentIds: agents.map(a => a.id), archived: false,
    pinnedMessageIds: [], bookmarkedMessageIds: [], pinnedAt: null, fsWriteApprovalMode: 'review',
    workspaceMode: 'sandbox', workspaceBoundPath: null, createdAt: 1, updatedAt: 2,
  }] } }))
  await page.route('**/api/conversations/*/pending-*', route => route.fulfill({ json: {
    pendingWrites: [], pendingSkillInstalls: [], pendingQuestions: [], pendingCommands: [],
  } }))
  await page.route('**/messages/history', route => route.fulfill({ json: {
    messages: [{ id: 'msg', conversationId, agentId, runId, role: 'agent', createdAt: 10,
      parts: [{ type: 'text', content: '我把开发工作分成两项，请确认计划。' }], status: 'complete',
      parentMessageId: null, mentionedAgentIds: [], usage: null }],
    eventId: '1', olderCursor: null, newerCursor: null, latestUserMessageId: null, latestAgentMessageId: 'msg',
  } }))
  const plan = [
    { id: 't3', agentId: 'ag_1', taskKind: 'code',
      task: '用原生 HTML、CSS 和 JavaScript 实现刷题应用。仅修改 frontend/ 目录，使用已有的接口。\n\n支持按题目难度筛选、在浏览器内提交代码、保存每道题的编辑记录。\n\n切换题目时保留未提交的草稿。',
      expectedOutputs: [{ id: 'project', type: 'project' }], acceptanceCriteria: ['移动端可以操作', '刷新后筛选条件不丢失'] },
    { id: 't4', agentId: 'ag_2', dependsOn: ['t3'], task: '核对前后端接口并运行现有测试，确认列表和提交功能正常。' },
  ]
  await page.route('**/pending-dispatch-plans', route => route.fulfill({ json: {
    pendingDispatchPlans: [{ id: 'pdp_review', conversationId, runId, agentId, createdAt: 10, plan }],
  } }))
  await page.route('**/pending-dispatch-plans/*', route => {
    requests.push([new URL(route.request().url()).pathname, route.request().postDataJSON()])
    return route.fulfill(requests.length === 1
      ? { status: 503, json: { error: 'offline' } }
      : { json: { ok: true } })
  })
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.locator('aside').getByText(title, { exact: true }).first().click()
  const summary = page.locator('summary').filter({ hasText: '前端工程师' }).first()
  const end = page.getByText('切换题目时保留未提交的草稿。', { exact: true })
  await expect(summary).toBeVisible()
  await expect(end).toBeHidden()
  await summary.press('Enter')
  await expect(end).toBeVisible()
  await expect(page.getByText('刷新后筛选条件不丢失')).toBeVisible()
  await expect(page.getByText(/project:project|checks 2/)).toHaveCount(0)
  await summary.click()
  await expect(end).toBeHidden()
  const composer = page.getByTestId('composer-input')
  await expect(page.getByText('修改计划', { exact: true })).toHaveCount(1)
  const revise = page.getByRole('button', { name: '修改计划', exact: true })
  await expect(revise.locator('svg.lucide-pencil-line')).toBeVisible()
  await revise.click()
  await expect(composer).toBeFocused()
  await expect(page.getByRole('status').filter({ hasText: '在下方输入修改意见' })).toBeVisible()
  expect(requests).toHaveLength(0)
  await composer.fill(feedback)
  await composer.press('Enter')
  await expect(page.getByText(/内容已保留/)).toBeVisible()
  await expect(composer).toHaveValue(feedback)
  await page.getByRole('button', { name: '提交修改意见', exact: true }).click()
  await expect(composer).toHaveValue('')
  const request = ['/api/conversations/conv_plan/pending-dispatch-plans/pdp_review', { action: 'revise', feedback }]
  expect(requests).toEqual([request, request])
  await page.setViewportSize({ width: 390, height: 844 })
  await summary.click()
  await expect(end).toBeVisible()
  expect(await summary.evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390)
})
