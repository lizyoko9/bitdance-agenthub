'use client'

import { Ban, Check, CheckCircle2, ChevronDown, Circle, Loader2, Network, PencilLine, X, XCircle } from 'lucide-react'
import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

import { AgentAvatar } from '@/components/agent-avatar'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { approvePendingDispatchPlan, rejectPendingDispatchPlan } from '@/lib/api'
import { emitUiCommand } from '@/lib/ui-command-events'
import { cn } from '@/lib/utils'
import type { DispatchExpectedOutput, DispatchPlanItem, DispatchTaskStatus } from '@/shared/types'
import type { DispatchState } from '@/stores/app-store'
import { useAppStore, usePendingQuestions } from '@/stores/app-store'

interface DispatchPlanCardProps {
  conversationId: string
  dispatch: DispatchState
}

export function DispatchPlanCard({ conversationId, dispatch }: DispatchPlanCardProps) {
  if (dispatch.reviewStatus === 'pending' && dispatch.pendingPlanId) {
    return (
      <DispatchPlanReviewCard
        key={dispatch.pendingPlanId}
        conversationId={conversationId}
        dispatch={dispatch}
        pendingPlanId={dispatch.pendingPlanId}
      />
    )
  }

  return <DispatchPlanReadOnlyCard dispatch={dispatch} />
}

// The chat can be narrow even on a wide screen when the artifact panel is open.
const reviewButton = 'h-9 px-2 sm:h-8 @max-[250px]/plan:gap-0.5 @max-[250px]/plan:px-1 @max-[250px]/plan:text-xs'

function DispatchPlanReviewCard({
  conversationId,
  dispatch,
  pendingPlanId,
}: {
  conversationId: string
  dispatch: DispatchState
  pendingPlanId: string
}) {
  const [busy, setBusy] = useState<null | 'approve' | 'reject'>(null)
  const [error, setError] = useState<string | null>(null)

  const handleApprove = async () => {
    if (busy) return
    setBusy('approve')
    setError(null)
    try {
      await approvePendingDispatchPlan(conversationId, pendingPlanId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(null)
    }
  }

  const handleReject = async () => {
    if (busy) return
    setBusy('reject')
    setError(null)
    try {
      await rejectPendingDispatchPlan(conversationId, pendingPlanId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(null)
    }
  }

  return (
    <Card className="min-w-0 bg-amber-50/50 py-0 ring-amber-300/70 dark:bg-amber-950/15 dark:ring-amber-900/50">
      <div className="space-y-3 p-3">
        <div className="@container/plan flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Network className="size-4 text-amber-600" />
            计划待确认 · {dispatch.plan.length} 项
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => void handleReject()}
              disabled={!!busy}
              className={cn(reviewButton, 'text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-950/30')}
            >
              {busy === 'reject' ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <X className="size-3.5" />
              )}
              拒绝
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => emitUiCommand({ type: 'revise-plan', conversationId, planId: pendingPlanId })}
              disabled={!!busy}
              className={reviewButton}
            >
              <PencilLine aria-hidden="true" className="size-3.5" />
              修改计划
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleApprove()}
              disabled={!!busy}
              className={reviewButton}
            >
              {busy === 'approve' ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Check className="size-3.5" />
              )}
              执行计划
            </Button>
          </div>
        </div>

        {dispatch.recovered && (
          <p className="text-xs leading-5 text-amber-800 dark:text-amber-200">
            服务重启后已恢复这份计划。请重新核对，确认后才会开始执行。
          </p>
        )}

        {error && (
          <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs wrap-anywhere text-destructive">
            {error}
          </div>
        )}

        <PlanTaskList dispatch={dispatch} />
      </div>
    </Card>
  )
}

const STATUS_LABELS: Record<DispatchTaskStatus, string> = {
  pending: '待执行', running: '执行中', complete: '已完成',
  aborted: '已中止', skipped: '已跳过', failed: '失败',
}
const TASK_LABELS = {
  code: '开发', test: '测试', review: '审查', design: '设计', doc: '文档', analysis: '分析',
}
const OUTPUT_LABELS = {
  web_app: '网页应用', document: '文档', diagram: '图表', image: '图片', ppt: '演示文稿', project: '项目文件',
}

function outputName(output: DispatchExpectedOutput) {
  const label = OUTPUT_LABELS[output.type]
  const description = output.description?.trim()
  if (!description || description === label || description === 'Workspace project files written by this code task') {
    return label
  }
  return `${description}（${label}）`
}

function taskPreview(task: string) {
  const text = task.trim().replace(/^#+\s+/, '').replace(/\*\*|\x60/g, '').replace(/\s+/g, ' ')
  const chars = Array.from(text.slice(0, 160))
  return chars.length > 76 ? chars.slice(0, 76).join('') + '…' : text
}

function PlanTaskList({ dispatch }: { dispatch: DispatchState }) {
  const agents = useAppStore((s) => s.agents)
  const questions = usePendingQuestions(dispatch.conversationId ?? null)
  const reviewing = dispatch.reviewStatus === 'pending'
  const tasks = new Map(dispatch.plan.map((task, index) => {
    const name = agents[task.agentId]?.name
    return [task.id, { task, label: `第 ${index + 1} 项${name ? `（${name}）` : ''}` }]
  }))
  const taskLabel = (id: string) => tasks.get(id)?.label ?? '上轮任务'

  return (
    <div className="space-y-2">
      {dispatch.plan.map((task, index) => {
        const status = dispatch.reviewStatus === 'rejected' ? 'skipped' : dispatch.taskStatus[task.id] ?? 'pending'
        const agent = agents[task.agentId]
        const attempts = dispatch.taskAttempts?.[task.id] ?? 0
        const waiting = status === 'running' && questions.some(q => q.runId === dispatch.childRunIds[task.id])
        const blockedBy = status === 'pending' && dispatch.reviewStatus === 'approved'
          ? task.dependsOn?.filter(id => dispatch.taskStatus[id] === 'running' || dispatch.taskStatus[id] === 'pending')
          : undefined
        const reason = waiting ? '等待你回答问题' : dispatch.taskReasons?.[task.id] ??
          (blockedBy?.length ? `等待${blockedBy.map(taskLabel).join('、')}完成` : undefined)
        const active = status === 'running' && !reason
        const inputs = task.inputs?.map(input => {
          const output = tasks.get(input.fromTaskId)?.task.expectedOutputs?.find(item => item.id === input.outputId)
          const source = `${taskLabel(input.fromTaskId)}提供的${output ? outputName(output) : '交付物'}`
          return `${source}${input.description ? `，${input.description}` : ''}${input.required === false ? '（可选）' : ''}`
        })
        return (
          <details
            key={task.id}
            className={cn(
              'group/task min-w-0 rounded-lg border bg-card text-xs leading-5 wrap-anywhere',
              (active || waiting) && 'border-amber-300 dark:border-amber-800',
              status === 'failed' && 'border-red-300 dark:border-red-900',
            )}
          >
            <summary className="cursor-pointer list-none rounded-lg p-3 hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-primary [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-2">
                {!reviewing && <StatusIcon status={status === 'running' && !active ? 'pending' : status} />}
                {agent && <AgentAvatar agent={agent} size="xs" />}
                <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{agent?.name ?? `第 ${index + 1} 项`}</span>
                  {agent && <span className="text-muted-foreground">第 {index + 1} 项</span>}
                  {task.taskKind && <span className="text-muted-foreground">{TASK_LABELS[task.taskKind]}</span>}
                  {!reviewing && !(status === 'running' && !active) && (
                    <span className={status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
                      {STATUS_LABELS[status]}
                    </span>
                  )}
                  {attempts > 0 && <span className="text-muted-foreground">第 {attempts} 次尝试</span>}
                </span>
                <span className="flex shrink-0 items-center gap-1 text-primary">
                  <span className="group-open/task:hidden">展开</span>
                  <span className="hidden group-open/task:inline">收起</span>
                  <ChevronDown className="size-3.5 group-open/task:rotate-180" />
                </span>
              </span>
              <span className="mt-1 block text-[13px] group-open/task:hidden">{taskPreview(task.task)}</span>
              {!!task.dependsOn?.length && !blockedBy?.length && (
                <span className="mt-1 block text-muted-foreground">依赖{task.dependsOn.map(taskLabel).join('、')}</span>
              )}
              {reviewing && !!task.requiredCommands?.length && (
                <span className="mt-1 block text-amber-800 group-open/task:hidden dark:text-amber-200">
                  含待执行命令，请展开核对
                </span>
              )}
              {reason && (
                <span className={cn(
                  'mt-1 block text-muted-foreground',
                  status === 'failed' && 'text-destructive',
                  waiting && 'text-amber-800 dark:text-amber-200',
                )}>{reason}</span>
              )}
            </summary>
            <TaskDetails task={task} inputs={inputs} reviewing={reviewing} />
          </details>
        )
      })}
    </div>
  )
}

function TaskDetails({ task, inputs, reviewing }: { task: DispatchPlanItem; inputs?: string[]; reviewing: boolean }) {
  const outputs = task.expectedOutputs?.map(output =>
    outputName(output) + (output.required === false ? '（可选）' : ''),
  )
  return (
    <div className="mx-3 space-y-3 border-t py-3 text-[13px]">
      <div className="space-y-1.5 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_li]:ml-5 [&_ol]:list-decimal [&_pre]:whitespace-pre-wrap [&_ul]:list-disc">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            img: ({ alt, src }) => <span>{alt}{typeof src === 'string' && `（${src}）`}</span>,
            a: ({ href, children }) => href && /^https?:\/\//i.test(href)
              ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline">{children}</a>
              : <span>{children}</span>,
            table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
          }}
        >
          {task.task}
        </ReactMarkdown>
      </div>
      <TaskItems label="所需材料" items={inputs} />
      <TaskItems label="涉及路径" items={task.targetPaths} />
      <TaskItems label="预期改动" items={task.expectedWorkspaceChanges} />
      <TaskItems label="交付内容" items={outputs} />
      <TaskItems label="验收要求" items={task.acceptanceCriteria} />
      {!!task.requiredCommands?.length && (
        <div className="space-y-1.5">
          <h4 className="font-medium">{reviewing ? '待执行命令' : '验证命令'}</h4>
          {task.requiredCommands.map((item, index) => (
            <div key={index} className="rounded-md bg-muted px-2.5 py-2">
              {item.description && <p>{item.description}</p>}
              <code dir="ltr" className="block text-xs whitespace-pre-wrap">{item.command}</code>
              {item.cwd && <p className="text-xs text-muted-foreground">运行目录 <code>{item.cwd}</code></p>}
              {item.timeoutMs != null && <p className="text-xs text-muted-foreground">超时 {item.timeoutMs / 1000} 秒</p>}
            </div>
          ))}
        </div>
      )}
      <TaskItems label="验收依据" items={task.requiredEvidence} />
    </div>
  )
}

function TaskItems({ label, items }: { label: string; items?: string[] }) {
  if (!items?.length) return null
  return (
    <div>
      <h4 className="mb-1 font-medium">{label}</h4>
      <ul className="ml-4 list-disc space-y-1 marker:text-muted-foreground">
        {items.map((item, index) => <li key={index} className="whitespace-pre-wrap">{item}</li>)}
      </ul>
    </div>
  )
}

function DispatchPlanReadOnlyCard({ dispatch }: { dispatch: DispatchState }) {
  const total = dispatch.plan.length
  const displayStatuses = dispatch.plan.map((task) =>
    dispatch.reviewStatus === 'rejected' ? 'skipped' : (dispatch.taskStatus[task.id] ?? 'pending'),
  )
  const done = displayStatuses.filter(isTerminalStatus).length
  const allDone = total > 0 && done === total
  const hasFailed = displayStatuses.some((s) => s === 'failed' || s === 'aborted')
  const hasSkipped = displayStatuses.some((s) => s === 'skipped')
  const progress = total > 0 ? Math.round((done / total) * 100) : 0
  const rejected = dispatch.reviewStatus === 'rejected'
  const active = dispatch.plan.some((task, i) =>
    !isTerminalStatus(displayStatuses[i]) && !dispatch.taskReasons?.[task.id],
  )

  return (
    <Card
      className={cn(
        'min-w-0 bg-primary/5 py-0 ring-primary/20',
        rejected && 'border-zinc-300 bg-muted/40 dark:border-zinc-800',
      )}
    >
      <div className="space-y-3 p-3">
        <div className="flex items-center gap-2">
          {rejected ? (
            <Ban className="size-4 text-zinc-500" />
          ) : (
            <Network className={cn('size-4 text-primary', active && 'animate-pulse')} />
          )}
          <div className="text-sm font-medium">
            {rejected ? '计划已取消' : '任务拆解'} · {total} 项
          </div>
          <div className="ml-auto text-xs text-muted-foreground">
            {done} / {total}
          </div>
        </div>

        <div className="h-1 overflow-hidden rounded-full bg-primary/10">
          <div
            className={cn(
              'h-full rounded-full transition-all duration-500 ease-out',
              allDone && hasFailed && 'bg-red-500',
              allDone && !hasFailed && hasSkipped && 'bg-zinc-400',
              allDone && !hasFailed && !hasSkipped && 'bg-emerald-500',
              !allDone && !rejected && 'bg-primary',
              rejected && 'bg-zinc-400',
            )}
            style={{ width: `${progress}%` }}
          />
        </div>

        <PlanTaskList dispatch={dispatch} />
      </div>
    </Card>
  )
}

function isTerminalStatus(status: DispatchTaskStatus): boolean {
  return status === 'complete' || status === 'failed' || status === 'aborted' || status === 'skipped'
}

function StatusIcon({ status }: { status: DispatchTaskStatus }) {
  const base = 'mt-0.5 size-3.5 shrink-0 transition-colors'
  if (status === 'pending') {
    return <Circle className={cn(base, 'text-muted-foreground/40')} />
  }
  if (status === 'running') {
    return <Loader2 className={cn(base, 'animate-spin text-amber-600')} />
  }
  if (status === 'complete') {
    return (
      <CheckCircle2
        className={cn(base, 'text-emerald-600 animate-in zoom-in-50 duration-300')}
      />
    )
  }
  if (status === 'aborted' || status === 'skipped') {
    return <Ban className={cn(base, 'text-zinc-500 animate-in zoom-in-50 duration-300')} />
  }
  return <XCircle className={cn(base, 'text-red-600 animate-in zoom-in-50 duration-300')} />
}
