import type { DispatchPlanItem, StreamEvent } from '@/shared/types'

export type Scenario = 'practice' | 'repair' | 'sales'
export type Stage = 'plan' | 'running' | 'review' | 'declined' | 'done'
export const conversationId = 'demo'
export const coordinator = 'coordinator'
export const agents: Record<string, { name: string; color: string }> = {
  coordinator: { name: '协作助手', color: '#5b58dd' },
  frontend: { name: '前端工程师', color: '#008b86' },
  backend: { name: '后端工程师', color: '#3d69d6' },
  tester: { name: '测试工程师', color: '#a056bd' },
  analyst: { name: '数据分析师', color: '#0a8294' },
  writer: { name: '报告编辑', color: '#cb6721' },
}

export const scenarios = {
  practice: {
    label: '开发练习平台', title: '算法练习平台', caption: '多 Agent 协作',
    prompt: '帮我做一个刷题平台，支持按难度筛选和记录练习进度。',
    response: '我会让前后端同时搭建题库和练习界面，再交给测试工程师核对进度。你可以先调整计划。',
    result: '应用预览',
  },
  repair: {
    label: '修复运费计算', title: '购物车满额免邮', caption: '排查与审批',
    prompt: '订单满 100 元应该免邮，为什么刚好 100 元还收了 8 元？修复前让我先看一下改动。',
    response: '我会先复现这笔订单，定位出错的条件。等你确认修改后，再用临界金额复测。',
    result: '变更对比',
  },
  sales: {
    label: '生成销售报告', title: '渠道销售分析', caption: '数据与交付',
    prompt: '请汇总三个渠道的销售数据，核对总额，生成一份我能下载的报告。',
    response: '我会按渠道汇总原始明细，把结论写进报告，再独立核对报告与明细的合计。',
    result: '数据报告',
  },
} as const

export function planFor(scenario: Scenario, revised: boolean): DispatchPlanItem[] {
  const task = (agentId: string, task: string, ...dependsOn: string[]) => ({ id: agentId, agentId, task, dependsOn })
  if (scenario === 'practice') return [
    task('frontend', revised ? '增加收藏星标和「只看收藏」筛选' : '设计题目列表、难度筛选和进度环'),
    task('backend', revised ? '保存练习进度和收藏记录' : '提供题库数据，记录每道题的完成状态'),
    task('tester', revised ? '检查收藏、筛选和练习进度' : '验证难度筛选与进度更新', 'frontend', 'backend'),
  ]
  if (scenario === 'repair') return [
    task('tester', '用 100 元订单复现多收运费的问题'),
    task('backend', '定位免邮条件，提交最小改动供审批', 'tester'),
    { ...task('tester', '批准后复测门槛上下的三笔订单', 'backend'), id: 'retest' },
  ]
  return [
    task('analyst', '读取渠道明细，汇总销售额'),
    task('writer', '整理渠道表现，生成 Markdown 报告', 'analyst'),
    task('tester', '把报告数字与明细重新核对', 'writer'),
  ]
}

type Payload<T> = T extends StreamEvent ? Omit<T, 'conversationId' | 'timestamp'> : never
type Action = { at: number; event: StreamEvent }
type Command = [command: string, output: string, exitCode?: number]

export function playback(scenario: Scenario, revised: boolean, retest: boolean, summary: string) {
  const plan = planFor(scenario, revised)
  const actions: Action[] = []
  const emit = (at: number, payload: Payload<StreamEvent>) => {
    actions.push({ at, event: { ...payload, timestamp: (retest ? 10000 : 0) + at, conversationId } })
  }
  if (!retest) {
    emit(0, { type: 'run.start', agentId: coordinator, runId: coordinator, triggerMessageId: 'brief' })
    emit(0, { type: 'dispatch.plan', runId: coordinator, plan })
  }
  function work(at: number, step: number, note: string, commands: Command[]) {
    const { id, agentId } = plan[step]
    const messageId = 'activity-' + id
    emit(at, { type: 'dispatch.start', parentRunId: coordinator, childRunId: id, agentId, taskId: id })
    emit(at, { type: 'run.start', agentId, runId: id, parentRunId: coordinator, triggerMessageId: 'brief' })
    emit(at, { type: 'message.start', messageId, agentId, runId: id })
    emit(at, { type: 'part.start', messageId, partIndex: 0, part: { type: 'thinking', content: note } })
    at += 260
    for (const [command, output, exitCode = 0] of commands) {
      const callId = id + '-' + at
      emit(at, { type: 'tool.call', toolName: 'bash', messageId, callId, args: { command } })
      at += 460
      emit(at, { type: 'tool.result', messageId, callId, isError: exitCode !== 0, result: { output, exitCode } })
    }
    emit(at, { type: 'message.end', messageId })
    emit(at, { type: 'run.end', runId: id, status: 'complete' })
    emit(at, { type: 'dispatch.end', parentRunId: coordinator, childRunId: id, taskId: id, status: 'complete' })
    return at + 230
  }

  let at: number
  let conclusion: string
  const review = scenario === 'repair' && !retest
  if (scenario === 'practice') {
    const ui = work(80, 0, '将列表筛选和完成状态分开，切换难度时保留已完成的题目。', [
      ['ls src', 'Practice.tsx   Progress.tsx   filters.ts'],
      ['pnpm build', revised ? 'Built practice board with bookmarks.' : 'Built practice board.'],
    ])
    const data = work(310, 1, '按题目编号保存每道题的状态。', [
      ['ls data', 'problems.json   progress.json'],
      ['node --test progress.test.js', '2 passed · 0 failed'],
    ])
    at = work(Math.max(ui, data), 2, '检查状态变化后统计与列表一致。', [
      ['pnpm test practice', revised ? 'PASS filter, progress, bookmarks' : 'PASS filter, progress'],
    ])
    conclusion = revised ? '已加上收藏功能。给题目点亮星标，再试试「只看收藏」。' : '练习平台已就绪。勾选一道题，看看进度环如何变化。'
  } else if (scenario === 'repair' && !retest) {
    at = work(80, 0, '先用正好达到门槛的金额复现问题。', [
      ['node --test shipping.test.js', 'FAIL shipping(100)\nExpected 0, received 8', 1],
    ])
    at = work(at, 1, '免邮条件漏掉了金额相等的情况，只需改动比较符。', [
      ['cat shipping.js', 'return total > 100 ? 0 : 8'],
    ])
    conclusion = '复现了多收的 8 元。把条件从 `> 100` 改成 `>= 100` 即可，等你确认后再复测。'
  } else if (scenario === 'repair') {
    at = work(80, 2, '保留门槛以下的运费，同时覆盖等于和高于门槛的订单。', [
      ['node --test shipping.test.js', 'PASS 99.99 → 8\nPASS 100.00 → 0\nPASS 100.01 → 0'],
    ])
    conclusion = '三笔订单复测通过。现在满 100 元免邮，99.99 元仍收 8 元运费。'
  } else {
    at = work(80, 0, '按渠道分组后从原始明细计算合计。', [['node summarize.js sales.csv', summary]])
    at = work(at, 1, '把汇总和渠道分布写入可下载的文件。', [['node report.js', 'sales-report.md generated']])
    at = work(at, 2, '按明细重新求和，与报告的汇总字段逐一比较。', [['node verify.js', 'PASS · sales.csv = sales-report.md']])
    conclusion = summary + ' 报告已核对，可以下载 Markdown 文件。'
  }
  const messageId = review ? 'finding' : 'delivery'
  emit(at, { type: 'message.start', messageId, agentId: coordinator, runId: coordinator })
  emit(at, { type: 'part.start', messageId, partIndex: 0, part: { type: 'text', content: '' } })
  for (let i = 0; i < conclusion.length; i += 3) {
    at += 42
    emit(at, { type: 'part.delta', messageId, partIndex: 0, delta: { type: 'text.append', text: conclusion.slice(i, i + 3) } })
  }
  emit(at, { type: 'message.end', messageId })
  if (!review) emit(at, { type: 'run.end', runId: coordinator, status: 'complete' })
  return { actions: actions.sort((a, b) => a.at - b.at), next: review ? 'review' as const : 'done' as const }
}
