import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { expect, it } from 'vitest'

import { projectExecutions } from '@/lib/execution-fold'
import { fileDeliveryAdvisoryMarkdown, type FileDeliveryAdvisory } from '@/shared/file-delivery-check'
import type { MessagePart, MessageRecord } from '@/shared/types'

import { PartList } from './message-parts'

function renderExecution(parts: MessagePart[], streaming = false, reveal = false) {
  const row: MessageRecord = {
    id: 'step', conversationId: 'conv', role: 'agent', agentId: 'agent', parts,
    status: streaming ? 'streaming' : 'complete', runId: 'run', parentMessageId: null,
    mentionedAgentIds: [], createdAt: 0, usage: null,
  }
  const projection = projectExecutions([row], new Set(), new Set(), reveal ? row.id : undefined)
  return renderToStaticMarkup(createElement(PartList, {
    parts, streaming, agentMessage: true, conversationId: row.conversationId,
    executions: projection.byMessage.get(row.id), onToggleExecution: () => {},
  }))
}

it('hides the initial reasoning before any tool call and exposes it on demand', () => {
  const thought: MessagePart = { type: 'thinking', content: '先检查目录结构' }
  const html = renderExecution([thought], true)
  expect(html).toContain('正在思考')
  expect(html).not.toContain('先检查目录结构')
  expect(html).not.toContain('项操作')
  expect(renderExecution([thought], false, true)).toContain('先检查目录结构')
})

it('keeps missing tool results and unpaired rejections visible even after streaming stops', () => {
  const parts: MessagePart[] = [
    { type: 'thinking', content: '确认参数' },
    { type: 'tool_use', callId: 'pending', toolName: 'bash', args: { command: 'pwd' } },
    { type: 'tool_result', callId: 'rejected', result: '请求已撤销', isError: true },
  ]
  const html = renderExecution(parts)
  expect(html).toContain('1 项无结果')
  expect(html).not.toContain('已执行')
  expect(html).toContain('请求已撤销')
  expect(renderExecution(parts, false, true)).toContain('未收到结果')
})

it('explains the actual turn limit for terminal agent errors and keeps user examples verbatim', () => {
  const raw = '[失败] iteration_limit: Custom agent reached its 12-turn limit while still requesting tools (turn 12/12)'
  const render = (agentMessage: boolean, content: string) => renderToStaticMarkup(createElement(PartList, {
    agentMessage, conversationId: 'conv', parts: [{ type: 'text', content }],
  }))
  const html = render(true, raw)
  expect(html).toContain('本次执行已达到 12 轮上限')
  expect(html).toContain('<summary class="cursor-pointer">技术详情</summary>')
  expect(html).toContain(raw)
  expect(render(false, raw)).not.toContain('技术详情')
  expect(render(true, '示例 ' + raw)).not.toContain('技术详情')
})

const advisory: FileDeliveryAdvisory = {
  origin: 'agent', sourcePath: 'source.md', sourceSha256: 'a'.repeat(64), generatorRunId: 'child-run',
  status: 'fail', checks: [
    { status: 'pass', line: 2, title: '核对行数' },
    { status: 'fail', line: 3, title: '核对差额', ruleId: 'delta', location: '$.rows[1].delta' },
    { status: 'unverified', line: 4, title: '核对说明', reason: '未覆盖' },
  ],
}

function receipt(source?: FileDeliveryAdvisory) {
  return renderToStaticMarkup(createElement(PartList, {
    conversationId: 'conversation',
    parts: [{ type: 'file_delivery_checks', advisory: source, checks: [{
      path: 'report.json', format: 'json', status: 'pass',
      evidence: { intent: 'update', change: 'changed', write: 'verified' },
    }] }],
  }))
}

it('separates source results and locations from successful basic file checks', () => {
  expect(receipt()).not.toContain('辅助检查')
  const html = receipt(advisory)
  expect(html).toContain('交付文件基础检查')
  expect(html).toContain('基础检查通过')
  expect(html).not.toContain('交付检查通过')
  expect(html).toContain('辅助检查 · 通过 1 项 · 失败 1 项 · 未验证 1 项')
  expect(html).toContain('Agent 指令中的来源 · source.md')
  expect(html).toContain('失败 · 第 3 行 · 核对差额 · $.rows[1].delta')
  expect(html).toContain('未验证 · 第 4 行 · 核对说明 · 未覆盖')
  expect(html).not.toContain('<button')
})

it('shows a source check with no evaluable rules as unverified', () => {
  const empty: FileDeliveryAdvisory = { origin: 'user', status: 'pass', checks: [], reason: '缺少完整读取回执。' }
  for (const text of [receipt(empty), fileDeliveryAdvisoryMarkdown(empty)]) {
    expect(text).toContain('辅助检查 · 未验证')
    expect(text).toContain('缺少完整读取回执。')
  }
})

it('keeps generated rule text literal in the web, mobile Markdown and conversation export', () => {
  const source: FileDeliveryAdvisory = { ...advisory, checks: [
    ...advisory.checks, { status: 'unverified', title: '`\n![image](https://example.com/image.png)<img />' },
  ] }
  expect(receipt(source)).not.toContain('<img')
  for (const includeProvenance of [true, false]) {
    const markdown = fileDeliveryAdvisoryMarkdown(source, includeProvenance)
    const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, markdown))
    expect(html).not.toContain('<img')
    expect(html).toContain('核对差额 · $.rows[1].delta')
    expect(html.includes('child-run')).toBe(includeProvenance)
    expect(html.includes('a'.repeat(64))).toBe(includeProvenance)
  }
})
