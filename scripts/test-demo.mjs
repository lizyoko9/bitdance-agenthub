import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'

import { chromium, expect } from '@playwright/test'

const project = '/bitdance-agenthub/'
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

function resource(pathname, prefix) {
  if (pathname === prefix) return 'index.html'
  if (!pathname.startsWith(prefix)) return
  const name = pathname.slice(prefix.length)
  if (/^(?:mark\.svg|assets\/[\w.-]+\.(?:css|js|svg))$/.test(name)) return name
}

async function serveBuild() {
  const root = fileURLToPath(new URL('../out/demo/', import.meta.url))
  const server = createServer(async (req, res) => {
    const name = resource(req.url, project)
    if (name && req.method === 'GET') {
      const path = join(root, name)
      try {
        // Reject symlinks, including a substituted assets directory.
        if (await realpath(path) === path) {
          const bytes = await readFile(path)
          res.writeHead(200, { 'Content-Type': mime[extname(name)] })
          return res.end(bytes)
        }
      } catch {
        // Missing files must fail like a static host, never fall back to index.html.
      }
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

async function verify(page, base) {
  const errors = []
  const networkTimeout = process.env.DEMO_URL ? 85_000 : 10_000
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.context().routeWebSocket('**/*', socket => {
    errors.push('Unexpected WebSocket')
    return socket.close()
  })
  await page.context().route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    // Chrome reports the static tab icon as "other" rather than "image".
    const favicon = request.resourceType() === 'other' && /\/mark(?:-[\w-]+)?\.svg$/.test(url.pathname)
    if (request.method() !== 'GET' || url.origin !== base.origin || !resource(url.pathname, base.pathname)
        || (!favicon && !['document', 'script', 'stylesheet', 'image'].includes(request.resourceType()))) {
      errors.push('Unexpected ' + request.resourceType() + ' request ' + request.method() + ' ' + url.pathname)
      return route.abort()
    }
    try {
      const response = await route.fetch({ maxRedirects: 0, timeout: networkTimeout })
      if (!response.ok()) errors.push(response.status() + ' ' + url.pathname)
      await route.fulfill({ response })
    } catch (error) {
      errors.push(url.pathname + ' ' + error.message)
      await route.abort().catch(() => {}) // Navigation may already have failed.
    }
  })

  page.setDefaultTimeout(10_000)
  page.setDefaultNavigationTimeout(networkTimeout + 5_000)
  const byId = id => page.getByTestId(id)
  const button = name => page.getByRole('button', { name, exact: true })
  const session = byId('demo-session')
  const stage = value => expect(session).toHaveAttribute('data-stage', value, { timeout: 10_000 })
  const click = id => byId(id).click()
  const controls = byId('execution-toggle')
  const noOverflow = async () => {
    const width = await page.evaluate(() => document.documentElement.scrollWidth)
    assert.ok(width <= page.viewportSize().width, 'Horizontal overflow at ' + page.viewportSize().width)
  }

  await page.clock.install()
  await page.goto(base.href)
  await expect(page.getByText('模拟回放', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: '下载桌面版' })).toHaveAttribute('href', /^https:\/\/github\.com\/lizyoko9\/bitdance-agenthub\/releases/)
  await stage('plan')
  await expect(button('只看收藏')).toHaveCount(0)
  await click('revise')
  await click('use-revision')
  await expect(session).toContainText('增加收藏星标')
  await click('start')
  await stage('running')
  await stage('done')
  await expect(controls.first()).toHaveAttribute('aria-expanded', 'false')
  await controls.first().click()
  await expect(session).toContainText('Built practice board with bookmarks.')
  await controls.first().click()
  await expect(session).not.toContainText('Built practice board with bookmarks.')
  for (const action of ['完成 合并区间', '收藏 合并区间']) {
    await button(action).click()
    await expect(button(action)).toHaveAttribute('aria-pressed', 'true')
  }
  await expect(session).toContainText('已完成 4 / 8 题')
  await button('只看收藏').click()
  await expect(button('完成 合并区间')).toBeVisible()
  await expect(page.getByRole('button', { name: /^完成 / })).toHaveCount(1)
  await noOverflow()

  // Reset and switch with tasks in flight, then advance beyond all stale callbacks.
  await click('restart')
  await click('start')
  await expect(controls.first()).toBeVisible()
  await click('restart')
  await page.clock.fastForward(12_000)
  await stage('plan')
  await expect(controls).toHaveCount(0)
  await expect(session).not.toContainText('增加收藏星标')
  await click('start')
  await expect(controls.first()).toBeVisible()
  await click('case-repair')
  await expect(byId('case-repair')).toHaveAttribute('aria-current', 'page')
  await page.clock.fastForward(12_000)
  await stage('plan')
  await expect(controls).toHaveCount(0)

  await click('start')
  await stage('review')
  await expect(controls.first()).toContainText('1 项失败')
  await expect(session).toContainText('return total >= 100 ? 0 : 8')
  await expect(byId('current-shipping')).toHaveText('¥8')
  await click('decline')
  await stage('declined')
  await expect(byId('current-shipping')).toHaveText('¥8')
  await expect(session).not.toContainText('三笔订单复测通过')
  await button('重新审核').click()
  await click('approve')
  await stage('done')
  await expect(session).toContainText('三笔订单复测通过')
  await expect(byId('current-shipping')).toHaveText('¥0')
  await button('¥99.99').click()
  await expect(byId('current-shipping')).toHaveText('¥8')
  await button('¥100.01').click()
  await expect(byId('current-shipping')).toHaveText('¥0')

  await click('case-sales')
  await expect(byId('case-sales')).toHaveAttribute('aria-current', 'page')
  await page.reload()
  await expect(byId('case-sales')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('link', { name: '下载报告' })).toHaveCount(0)
  await click('start')
  await stage('done')
  await expect(session).toContainText('¥96,000')
  await button('原始明细').click()
  await expect(page.getByRole('table')).toContainText('¥48,000')
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: '下载报告' }).click(),
  ])
  assert.equal(download.suggestedFilename(), 'sales-report.md')
  const report = await text(await download.createReadStream())
  for (const entry of ['¥96,000', '480', '¥200', '¥48,000', '¥30,000', '¥18,000']) {
    assert.ok(report.includes(entry), 'Missing sales figure ' + entry)
  }

  await page.setViewportSize({ width: 375, height: 812 })
  await click('case-practice')
  await stage('plan')
  await expect(byId('start')).toBeVisible()
  await noOverflow()
  await click('show-result')
  await expect(page.getByRole('region', { name: '应用预览' })).toBeVisible()
  await noOverflow()
  // Chrome can still be fetching the tab icon after the last UI assertion.
  await page.context().unrouteAll({ behavior: 'wait' })
  assert.deepEqual(errors, [])
}

const server = process.env.DEMO_URL ? null : await serveBuild()
let browser
try {
  const base = new URL(process.env.DEMO_URL || 'http://127.0.0.1:' + server.address().port + project)
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  await verify(page, base)
  process.stdout.write('AgentHub demo passed · ' + base.origin + base.pathname + '\n')
} finally {
  await browser?.close()
  server?.close()
}
