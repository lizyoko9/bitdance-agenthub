import { expect, test } from '@playwright/test'

import type { IsolatedChangesetSummary } from '../src/shared/isolated-workspace'
import type { StreamEvent } from '../src/shared/types'

test('isolated task sends explicitly and reloads one digest-bound review', async ({ page }) => {
  const conversationId = 'conv-e2e-isolated'
  const agentId = 'agent-e2e-isolated'
  const title = '隔离任务测试对话'
  const draft = '更新项目笔记'
  const runId = 'run-e2e-isolated'
  const digest = 'a'.repeat(64)
  const conversation = { id: conversationId, title, agentIds: [agentId], mode: 'single', archived: false,
    workspaceMode: 'local', workspaceBoundPath: '/fixture/project', fsWriteApprovalMode: 'review',
    pinnedMessageIds: [], bookmarkedMessageIds: [], pinnedAt: null, createdAt: 1, updatedAt: 1 }
  const file = { path: 'notes/project.md', kind: 'modified', oldSha256: 'b'.repeat(64), newSha256: 'c'.repeat(64), sizeBytes: 15 } as const
  const review: IsolatedChangesetSummary = { conversationId, runId, digest, status: 'pending', changes: [file] }
  const priorApplied: IsolatedChangesetSummary = { ...review, runId: 'run-prior-applied', digest: 'd'.repeat(64), status: 'applied' }
  const sends: Record<string, unknown>[] = []
  const decisions: Record<string, unknown>[] = []
  let persisted: IsolatedChangesetSummary | null = null
  let publicationPending = true
  let finishRun!: () => void
  const actorFinished = new Promise<void>((resolve) => { finishRun = resolve })
  const events: StreamEvent[] = [
    { type: 'run.start', conversationId, agentId, runId, timestamp: 10, triggerMessageId: 'message-e2e-isolated' },
    { type: 'run.end', conversationId, runId, timestamp: 11, status: 'complete' },
  ]

  let toolNames: string[] = []
  let isolatedProjectEdit = true
  await page.route('**/api/agents', (route) => route.fulfill({ json: { agents: [{ id: agentId, name: '隔离测试 Agent',
    avatar: '🤖', description: '仅测试', capabilities: [], systemPrompt: '', adapterName: 'custom', toolNames, isolatedProjectEdit,
    skillIds: [], isBuiltin: false, isOrchestrator: false, createdAt: 1,
  }] } }))
  await page.route('**/api/conversations', (route) => route.fulfill({ json: { conversations: [conversation] } }))
  await page.route('**/api/stream**', async (route) => {
    await actorFinished
    if (new URL(route.request().url()).searchParams.has('lastEventId')) {
      await route.fulfill({ status: 204 })
      return
    }
    await route.fulfill({ status: 200, contentType: 'text/event-stream',
      body: events.map((event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`).join('') })
  })
  await page.route(`**/api/conversations/${conversationId}/messages`, async (route) => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { messages: [], eventId: '1' } })
    const body = req.postDataJSON() as Record<string, unknown>
    sends.push(body)
    if (body.isolatedWorkspace && sends.length === 1) {
      return route.fulfill({ status: 400, json: { error: '隔离任务后端不可用' } })
    }
    if (body.isolatedWorkspace) {
      persisted = review
      await route.fulfill({ status: 202, json: { messageId: 'message-e2e-isolated', runIds: [runId] } })
      finishRun()
      return
    }
    return route.fulfill({ status: 202, json: { messageId: 'message-e2e-chat', runIds: [] } })
  })
  await page.route(`**/api/conversations/${conversationId}/isolated-workspace**`, (route) => {
    const req = route.request()
    if (req.method() === 'POST') {
      const decision = req.postDataJSON() as Record<string, unknown>
      decisions.push(decision)
      if (decision.reviewId === priorApplied.runId) {
        publicationPending = false
        return route.fulfill({ json: { review: priorApplied } })
      }
      persisted = { ...review, status: 'conflict', error: '项目文件已被编辑' }
      return route.fulfill({ status: 409, json: { review: persisted } })
    }
    const query = new URL(req.url()).searchParams
    if (!query.has('reviewId')) return route.fulfill({ json: { reviews: persisted ? [persisted, priorApplied] : [priorApplied],
      publicationPendingRunIds: publicationPending ? [priorApplied.runId] : [] } })
    const current = query.get('reviewId') === priorApplied.runId ? priorApplied : persisted
    expect(query.get('reviewId')).toBe(current?.runId)
    expect(query.get('path')).toBe(file.path)
    return route.fulfill({ json: { review: { ...current, changes: [{ ...file, oldText: 'Original text', newText: 'New frozen text' }] } } })
  })

  await page.goto('/')
  await page.locator('aside').getByText(title, { exact: true }).click()
  const composer = page.getByTestId('composer-input')
  const isolated = page.getByTestId('composer-send-isolated')
  await composer.fill(draft)
  await isolated.click()
  await expect(page.getByRole('alert').filter({ hasText: '隔离任务后端不可用' })).toBeVisible()
  await expect(composer).toHaveValue(draft)
  await expect(page.locator('[data-role="user"]')).toHaveCount(0)
  await isolated.click()
  await expect(composer).toHaveValue('')
  expect(sends.slice(0, 2)).toEqual([{ content: draft, isolatedWorkspace: true }, { content: draft, isolatedWorkspace: true }])

  await page.getByRole('button', { name: '隔离任务变更审核' }).click()
  const dialog = page.getByRole('dialog', { name: '隔离任务变更审核' })
  await expect(dialog).toContainText('New frozen text')
  await dialog.getByRole('button', { name: '应用整批' }).click()
  await expect(dialog).toContainText('项目文件已被编辑')
  await expect(dialog.getByRole('button', { name: '应用整批' })).toHaveCount(0)
  expect(decisions).toEqual([{ reviewId: runId, digest, action: 'apply' }])

  await page.reload()
  await page.locator('aside').getByText(title, { exact: true }).click()
  await page.getByRole('button', { name: '隔离任务变更审核' }).click()
  await expect(dialog).toContainText('原项目已变化，应用发生冲突')
  await dialog.getByRole('combobox', { name: '任务运行' }).selectOption(priorApplied.runId)
  await expect(dialog).toContainText('文件已应用，项目产物尚未更新')
  await dialog.getByRole('button', { name: '重试更新项目产物' }).click()
  await expect(dialog.getByRole('button', { name: '重试更新项目产物' })).toHaveCount(0)
  expect(decisions[1]).toEqual({ reviewId: priorApplied.runId, digest: priorApplied.digest, action: 'apply' })
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await composer.fill('普通会话消息')
  await page.getByTestId('composer-send').click()
  await expect.poll(() => sends.length).toBe(3)
  expect(sends[2]).not.toHaveProperty('isolatedWorkspace')

  toolNames = ['fs_read', 'fs_write', 'bash']
  isolatedProjectEdit = false
  await page.reload()
  await page.locator('aside').getByText(title, { exact: true }).click()
  await expect(composer).toBeVisible()
  await expect(isolated).toHaveCount(0)
})
