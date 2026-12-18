import type { DispatchPlanItem, StreamEvent } from '@/shared/types'

export type Scenario = 'practice' | 'repair' | 'sales'
export type Stage = 'plan' | 'running' | 'review' | 'declined' | 'done'
export const conversationId = 'demo'
export const coordinator = 'coordinator'
export const agents: Record<string, { id: string; name: string }> = {
  coordinator: { id: coordinator, name: '协作助手' },
  frontend: { id: 'frontend', name: '前端工程师' },
  backend: { id: 'backend', name: '后端工程师' },
  tester: { id: 'tester', name: '测试工程师' },
  analyst: { id: 'analyst', name: '数据分析师' },
  writer: { id: 'writer', name: '报告编辑' },
}

export const scenarios = {
  practice: {
    label: '开发练习平台', title: '算法练习平台', caption: '多 Agent 协作',
    prompt: '帮我做一个刷题平台，支持按难度筛选和记录练习进度。',
    response: '我会让前后端同时搭建题库和练习界面，再交给测试工程师核对进度。你可以先调整计划。',
    revision: '增加收藏功能，可以只看收藏的题目',
    updated: '已把收藏加入计划。前后端会同时更新，测试工程师将核对收藏、筛选和练习进度。',
    result: '应用预览',
  },
  repair: {
    label: '修复运费计算', title: '购物车满额免邮', caption: '排查与审批',
    prompt: '订单满 100 元应该免邮，为什么刚好 100 元还收了 8 元？修复前让我先看一下改动。',
    response: '我会先复现这笔订单，定位出错的条件。等你确认修改后，再用临界金额复测。',
    revision: '再用一笔 50 元订单验证低金额运费',
    updated: '已加上 50 元订单。确认修改后，我会检查这笔订单和免邮门槛附近的三笔订单。',
    result: '变更对比',
  },
  sales: {
    label: '生成销售报告', title: '渠道销售分析', caption: '数据与交付',
    prompt: '请汇总三个渠道的销售数据，核对总额，生成一份我能下载的报告。',
    response: '我会按渠道汇总原始明细，把结论写进报告，再独立核对报告与明细的合计。',
    revision: '在报告中附上客单价的计算过程',
    updated: '已把客单价的计算过程加入报告，并安排测试工程师复核。',
    result: '数据报告',
  },
} as const

export function planFor(scenario: Scenario, revised: boolean): DispatchPlanItem[] {
  function task(agentId: string, task: string, check: string, ...dependsOn: string[]): DispatchPlanItem {
    return { id: agentId, agentId, task, dependsOn, acceptanceCriteria: [check] }
  }
  if (scenario === 'practice') return [
    task('frontend', revised ? '增加收藏星标和「只看收藏」筛选' : '设计题目列表、难度筛选和进度环',
      revised ? '只看收藏时，取消星标会移除对应题目。' : '切换难度时，已完成的题目和总进度保持不变。'),
    task('backend', revised ? '保存练习进度和收藏记录' : '提供题库数据，记录每道题的完成状态',
      revised ? '收藏状态和完成状态可独立切换。' : '题库包含 8 道题，初始已完成 3 道。'),
    task('tester', revised ? '检查收藏、筛选和练习进度' : '验证难度筛选与进度更新',
      '勾选一道未完成的题后，完成数和进度环同步更新。', 'frontend', 'backend'),
  ]
  if (scenario === 'repair') return [
    task('tester', '用 100 元订单复现多收运费的问题', '确认原运费为 8 元，预期为 0 元。'),
    task('backend', '定位免邮条件，提交最小改动供审批', '只调整免邮门槛，在用户批准前保留原规则。', 'tester'),
    { ...task('tester', revised ? '复测门槛附近和 50 元订单的运费' : '批准后复测门槛上下的三笔订单',
      '低于 100 元收取 8 元，达到或超过 100 元免邮。', 'backend'), id: 'retest' },
  ]
  return [
    task('analyst', '读取渠道明细，汇总销售额', '按官网、小程序和线下门店分别汇总销售额及订单量。'),
    task('writer', revised ? '生成 Markdown 报告，附上客单价计算过程' : '整理渠道表现，生成 Markdown 报告',
      '列出三个渠道的销售额、订单量和销售占比。', 'analyst'),
    task('tester', '把报告数字与明细重新核对', revised ? '将销售总额除以总订单量，核对报告中的公式与结果。'
      : '各渠道销售额、订单量之和应分别等于报告中的总额和总订单量。', 'writer'),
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
      ['node --test shipping.test.js', (revised ? 'PASS 50.00 → 8\n' : '') + 'PASS 99.99 → 8\nPASS 100.00 → 0\nPASS 100.01 → 0'],
    ])
    conclusion = revised ? '四笔订单复测通过。50 元订单仍收 8 元运费，满 100 元免邮。' : '三笔订单复测通过。现在满 100 元免邮，99.99 元仍收 8 元运费。'
  } else {
    at = work(80, 0, '按渠道分组后从原始明细计算合计。', [['node summarize.js sales.csv', summary]])
    at = work(at, 1, '把汇总和渠道分布写入可下载的文件。', [['node report.js', revised ? 'sales-report.md generated with calculation' : 'sales-report.md generated']])
    at = work(at, 2, '按明细重新求和，与报告的汇总字段逐一比较。', [['node verify.js', 'PASS · sales.csv = sales-report.md']])
    conclusion = summary + (revised ? ' 客单价计算过程已附在报告中，可以下载核对。' : ' 报告已核对，可以下载 Markdown 文件。')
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
