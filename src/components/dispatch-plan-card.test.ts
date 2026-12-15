import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { DispatchState } from '@/stores/app-store'

import { DispatchPlanCard } from './dispatch-plan-card'

const description = '完善库存页的编辑与撤销。'.repeat(12)
const plan: DispatchState['plan'] = [
  {
    id: 't3', agentId: 'ag_code', taskKind: 'code',
    task: `**库存管理**\n\n${description}\n\n保留未提交记录。`,
    targetPaths: ['app/inventory.ts'],
    expectedWorkspaceChanges: ['接入撤销操作'],
    expectedOutputs: [{ id: 'project', type: 'project' }],
    acceptanceCriteria: ['支持离线编辑', '撤销后列表和库存合计都应更新'],
    requiredCommands: [{ command: 'pnpm test --filter "<script>check()</script>"', cwd: 'client', timeoutMs: 45000 }],
    requiredEvidence: ['提供测试记录'],
  },
  {
    id: 't4', agentId: 'ag_test', task: '检查编辑结果', dependsOn: ['t3'],
    inputs: [{ fromTaskId: 't3', outputId: 'project', description: '查看变更后的页面' }],
    expectedOutputs: [{ id: 'test_report', type: 'document', description: '回归报告', required: false }],
  },
]

function renderCard(overrides: Partial<DispatchState> = {}) {
  const dispatch: DispatchState = {
    conversationId: 'conv', runId: 'run', messageId: 'msg', plan, childRunIds: {},
    reviewStatus: 'pending', pendingPlanId: 'review', taskStatus: { t3: 'pending', t4: 'pending' },
    ...overrides,
  }
  return renderToStaticMarkup(createElement(DispatchPlanCard, { dispatch, conversationId: 'conv' }))
}

describe('DispatchPlanCard', () => {
  it('offers review actions in order and exposes complete task contracts through native disclosures', () => {
    const html = renderCard()
    expect(html).toMatch(/拒绝[\s\S]*修改计划[\s\S]*执行计划/)
    expect(html).not.toContain('想改计划')
    expect(html.match(/<details\b/g)).toHaveLength(2)
    expect(html.match(/<summary\b/g)).toHaveLength(2)
    expect(html).toMatch(/<summary[^>]*>[\s\S]*?展开[\s\S]*?含待执行命令[\s\S]*?<\/summary>/)
    expect(html).not.toContain('line-clamp')
    expect(html).toContain(description)
    expect(html).toContain('保留未提交记录。')
    expect(html).toContain('app/inventory.ts')
    expect(html).toContain('接入撤销操作')
    expect(html).toMatch(/验收要求[\s\S]*支持离线编辑[\s\S]*撤销后列表和库存合计都应更新/)
    expect(html).toMatch(/待执行命令[\s\S]*pnpm test[\s\S]*&lt;script&gt;[\s\S]*client[\s\S]*45 秒/)
    expect(html).toContain('提供测试记录')
    expect(html).toContain('依赖第 1 项')
    expect(html).toContain('第 1 项提供的项目文件，查看变更后的页面')
    expect(html).toContain('回归报告（文档）（可选）')
    expect(html).not.toMatch(/t3|ag_code|project:project|t3\.project|checks 2|<script>/)
  })

  it('keeps details and failure context while running without any review controls', () => {
    const html = renderCard({
      reviewStatus: 'approved', pendingPlanId: undefined,
      taskStatus: { t3: 'failed', t4: 'skipped' },
      taskAttempts: { t3: 2 }, taskReasons: { t3: '测试失败', t4: '所需文件未生成' },
    })
    expect(html).not.toMatch(/修改计划|执行计划|拒绝/)
    expect(html).toMatch(/<summary[^>]*>[\s\S]*?第 2 次尝试[\s\S]*?测试失败[\s\S]*?<\/summary>/)
    expect(html).toContain('所需文件未生成')
    expect(html).toContain(description)
    expect(html).toContain('验证命令')
    expect(html).toContain('撤销后列表和库存合计都应更新')
  })

  it('renders old text-only tasks without empty sections or active embedded content', () => {
    const html = renderCard({
      plan: [{ id: 't3', agentId: 'ag_code', task: '![图片](https://example.com/track) [说明](javascript:alert(1))' }],
      reviewStatus: 'rejected', pendingPlanId: undefined,
    })
    expect(html).toContain('计划已取消')
    expect(html).toContain('说明')
    expect(html).not.toMatch(/<img\b|<a\b|<script\b|验收要求|验收依据|交付内容|待执行命令|修改计划/)
  })
})
