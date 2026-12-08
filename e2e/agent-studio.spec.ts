import { expect, test, type Page } from '@playwright/test'

async function openScratch(page: Page) {
  await page.goto('/agents/new')
  await page.getByRole('button', { name: '从零创建', exact: true }).first().click()
}

test('仅隔离编码预设独立保存到 Agent，普通会话继续使用非工作区工具', async ({ page, request }) => {
  await openScratch(page)
  const name = 'E2E isolated-only coding'
  await page.getByPlaceholder('例：TestBot').fill(name)
  await page.getByPlaceholder('一句话讲清楚它能做什么').fill('在项目副本中编辑，审核后写回')
  await page.getByRole('button', { name: /仅隔离编码/ }).click()
  await expect(page.getByRole('checkbox', { name: /隔离项目编辑/ })).toBeChecked()

  const submission = page.waitForResponse(res => new URL(res.url()).pathname === '/api/agents' && res.request().method() === 'POST')
  await page.getByRole('button', { name: '创建 Agent', exact: true }).click()
  const result = await submission
  expect(result.status()).toBe(201)
  const { agent } = await result.json() as { agent: { id: string } }
  try {
    const { agents } = await (await request.get('/api/agents')).json() as {
      agents: { id: string; isolatedProjectEdit: boolean | null; toolNames: string[] }[]
    }
    const saved = agents.find(row => row.id === agent.id)
    expect(saved?.isolatedProjectEdit).toBe(true)
    expect(saved?.toolNames.slice().sort()).toEqual(['ask_user', 'read_attachment'])

    await page.getByRole('button', { name: 'Agents', exact: true }).click()
    const card = page.locator('aside .group').filter({ has: page.getByText(name, { exact: true }) })
    await card.getByTitle('编辑 Agent').click()
    const edit = page.getByRole('dialog', { name: '编辑 Agent' })
    await edit.getByRole('tab', { name: '工具与提示词' }).click()
    const permission = edit.getByRole('checkbox', { name: /隔离项目编辑/ })
    await expect(permission).toBeChecked()
    await permission.uncheck()
    const update = page.waitForResponse(res => new URL(res.url()).pathname === `/api/agents/${agent.id}` && res.request().method() === 'PATCH')
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    expect((await update).status()).toBe(200)
    const after = await (await request.get('/api/agents')).json() as { agents: typeof agents }
    const revoked = after.agents.find(row => row.id === agent.id)
    expect(revoked?.isolatedProjectEdit).toBe(false)
    expect(revoked?.toolNames.slice().sort()).toEqual(['ask_user', 'read_attachment'])
  } finally {
    await request.delete(`/api/agents/${agent.id}`)
  }
})

test('能力标签保留键入的分隔符，并在保存时拆分为独立标签', async ({ page, request }) => {
  await openScratch(page)
  await page.getByPlaceholder('例：TestBot').fill('E2E Studio tags')
  await page.getByPlaceholder('一句话讲清楚它能做什么').fill('测试 Agent Studio 能力标签')
  const tags = page.getByPlaceholder('testing, react, vitest')
  await tags.pressSequentially('react, vitest')
  await expect(tags).toHaveValue('react, vitest')
  await expect(page.locator('aside').getByText('react', { exact: true })).toBeVisible()
  await expect(page.locator('aside').getByText('vitest', { exact: true })).toBeVisible()

  const savedResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/agents' && response.request().method() === 'POST',
  )
  await page.getByRole('button', { name: '创建 Agent', exact: true }).click()
  const response = await savedResponse
  expect(response.status()).toBe(201)
  const { agent } = await response.json()
  try {
    expect(agent.capabilities).toEqual(['react', 'vitest'])
    const persisted = await request.get('/api/agents')
    const { agents } = await persisted.json()
    expect(agents.find((item: { id: string }) => item.id === agent.id).capabilities).toEqual(['react', 'vitest'])
  } finally {
    await request.delete(`/api/agents/${agent.id}`)
  }
})

test('模板和重置同步能力标签文本，切换从零创建时清空', async ({ page }) => {
  await page.goto('/agents/new')
  await page.getByRole('button').filter({ hasText: '全栈实现助手' }).first().click()
  const tags = page.getByPlaceholder('testing, react, vitest')
  const originalTags = '代码实现, 文件修改, 命令验证, 交付总结'
  await expect(tags).toHaveValue(originalTags)
  await tags.fill('temporary, edit')
  await page.getByRole('button', { name: '重置', exact: true }).click()
  await expect(tags).toHaveValue(originalTags)
  await page.getByRole('button', { name: '返回模板市场', exact: true }).click()
  await page.getByRole('button', { name: '从零创建', exact: true }).first().click()
  await expect(tags).toHaveValue('')
})
