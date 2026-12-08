'use client'

import { FileDiff } from 'lucide-react'
import { useTheme } from 'next-themes'
import { useEffect, useMemo, useState } from 'react'
import ReactDiffViewer, { DiffMethod } from 'react-diff-viewer-continued'

import { buildDiffStyles } from '@/components/diff-viewer-styles'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { decideIsolatedReview, fetchIsolatedReviewFile, fetchIsolatedReviews } from '@/lib/api'
import type { IsolatedChangesetSummary, IsolatedChangesetView } from '@/shared/isolated-workspace'
import { useAppStore } from '@/stores/app-store'

const STATUS_LABEL: Record<IsolatedChangesetSummary['status'], string> = {
  pending: '待审核',
  unsupported: '含不支持的变更，无法应用',
  applied: '已应用到项目',
  rejected: '已拒绝',
  conflict: '原项目已变化，应用发生冲突',
  recovery_required: '应用未完成，需要恢复',
}

const CHANGE_LABEL: Record<IsolatedChangesetSummary['changes'][number]['kind'], string> = {
  added: '新增', modified: '修改', deleted: '删除', unsupported: '不支持',
}

export function IsolatedWorkspaceReview({ conversationId }: { conversationId: string }) {
  const completedRuns = useAppStore((s) => Object.values(s.runsByConv[conversationId] ?? {})
    .filter((run) => !run.parentRunId && run.status === 'complete').length)
  const connected = useAppStore((s) => s.streamConnected)
  const [open, setOpen] = useState(false)
  const [reviews, setReviews] = useState<IsolatedChangesetSummary[] | null>(null)
  const [selectedRun, setSelectedRun] = useState('')
  const [selectedPath, setSelectedPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [failure, setFailure] = useState('')
  const [decisionError, setDecisionError] = useState('')
  const [publicationPending, setPublicationPending] = useState<string[]>([])

  useEffect(() => {
    const controller = new AbortController()
    fetchIsolatedReviews(conversationId, controller.signal).then(({ reviews: list, publicationPendingRunIds }) => {
      if (controller.signal.aborted) return
      setReviews(list)
      setPublicationPending(publicationPendingRunIds)
      setFailure('')
    }).catch(() => {
      if (!controller.signal.aborted) setFailure('无法读取审核状态')
    })
    return () => controller.abort()
  }, [conversationId, completedRuns, connected, open, reload])

  const review = reviews?.find(({ runId }) => runId === selectedRun) ??
    reviews?.find(({ status }) => status === 'pending') ?? reviews?.[0]
  const file = review?.changes.find(({ path }) => path === selectedPath) ?? review?.changes[0]
  const pending = reviews?.some(({ status }) => status === 'pending') || publicationPending.length > 0
  const retryingPublication = !!review && publicationPending.includes(review.runId)

  const decide = async (action: 'apply' | 'reject') => {
    if (!review || busy) return
    setSelectedRun(review.runId)
    setBusy(true)
    setDecisionError('')
    try {
      const outcome = await decideIsolatedReview(conversationId, review, action)
      setReviews((current) => current?.map((item) => item.runId === review.runId ? outcome.review : item) ?? null)
      setPublicationPending((current) => {
        const others = current.filter((runId) => runId !== review.runId)
        return outcome.publicationPending ? [...others, review.runId] : others
      })
      if (outcome.error) setDecisionError(outcome.error)
    } catch (error) {
      setDecisionError(error instanceof Error ? error.message : '无法确认审核结果')
      setReload((version) => version + 1)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="icon-sm" variant={pending ? 'default' : 'ghost'}
        title="隔离任务变更审核" aria-label="隔离任务变更审核" />}>
        <FileDiff className="size-4" />
      </DialogTrigger>
      <DialogContent className="flex h-[min(720px,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <DialogHeader className="shrink-0 border-b px-4 py-3 pr-12">
          <DialogTitle>隔离任务变更审核</DialogTitle>
          <DialogDescription>审核任务结束时保留的文件内容，确认后整批应用到本地项目。</DialogDescription>
        </DialogHeader>
        {failure && (
          <div role="alert" className="flex items-center justify-between gap-3 border-b px-4 py-2 text-xs text-destructive">
            {failure}<Button variant="outline" size="sm" onClick={() => setReload((version) => version + 1)}>重试</Button>
          </div>
        )}
        {review ? (
          <>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs">
              <label className="flex items-center gap-2">
                任务运行
                <select value={review.runId} disabled={busy} className="max-w-44 rounded-md border bg-background px-2 py-1"
                  onChange={(event) => { setSelectedRun(event.target.value); setSelectedPath(''); setDecisionError('') }}>
                  {reviews?.map((item) => <option key={item.runId} value={item.runId}>
                    {publicationPending.includes(item.runId) ? '产物待更新' : STATUS_LABEL[item.status]} · {item.runId}
                  </option>)}
                </select>
              </label>
              <span role="status">{STATUS_LABEL[review.status]}</span>
            </div>
            <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
              <ul aria-label="变更文件" className="max-h-36 shrink-0 overflow-y-auto border-b px-2 py-1 sm:max-h-none sm:w-52 sm:border-r sm:border-b-0">
                {review.changes.map((item) => (
                  <li key={item.path}>
                    <Button type="button" size="sm" variant={file?.path === item.path ? 'secondary' : 'ghost'}
                      aria-pressed={file?.path === item.path} title={item.path} className="w-full justify-start gap-2 px-2"
                      onClick={() => setSelectedPath(item.path)}>
                      <span className="shrink-0 text-xs text-muted-foreground">{CHANGE_LABEL[item.kind]}</span>
                      <span className="min-w-0 truncate font-mono text-xs">{item.path}</span>
                    </Button>
                  </li>
                ))}
              </ul>
              {file && open && (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  {file.reason && (
                    <p className="shrink-0 break-words border-b px-4 py-2.5 text-xs text-muted-foreground">{file.reason}</p>
                  )}
                  <FrozenDiff key={JSON.stringify([review.runId, review.digest, file.path])}
                    conversationId={conversationId} runId={review.runId} digest={review.digest} filePath={file.path} />
                </div>
              )}
            </div>
            <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-4 py-2.5">
              <p className="flex-1 break-words text-xs text-muted-foreground" aria-live="polite">
                {decisionError || review.error || (retryingPublication
                  ? '文件已应用，项目产物尚未更新。'
                  : review.status === 'recovery_required' ? '检查原项目文件，再处理恢复。' : '')}
              </p>
              {(review.status === 'pending' || review.status === 'unsupported') && (
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" disabled={busy || !!failure}
                    onClick={() => void decide('reject')}>拒绝整批</Button>
                  {review.status === 'pending' && (
                    <Button type="button" size="sm" disabled={busy || !!failure}
                      onClick={() => void decide('apply')}>应用整批</Button>
                  )}
                </div>
              )}
              {retryingPublication && review.status === 'applied' && (
                <Button type="button" size="sm" variant="outline" disabled={busy}
                  onClick={() => void decide('apply')}>重试更新项目产物</Button>
              )}
            </footer>
          </>
        ) : !failure && (
          <p role="status" className="p-4 text-sm text-muted-foreground">{reviews ? '暂无变更审核' : '正在加载审核…'}</p>
        )}
      </DialogContent>
    </Dialog>
  )
}

function FrozenDiff({ conversationId, runId, digest, filePath }: {
  conversationId: string; runId: string; digest: string; filePath: string
}) {
  const { resolvedTheme } = useTheme()
  const isDark = resolvedTheme === 'dark'
  const styles = useMemo(() => buildDiffStyles(isDark), [isDark])
  const [change, setChange] = useState<IsolatedChangesetView['changes'][number] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetchIsolatedReviewFile(conversationId, runId, filePath, controller.signal).then((review) => {
      if (controller.signal.aborted) return
      const current = review.changes.find(({ path }) => path === filePath)
      if (review.digest === digest && current) setChange(current)
      else setFailed(true)
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true)
    })
    return () => controller.abort()
  }, [conversationId, runId, digest, filePath])

  if (!change) {
    return <p role="status" className="p-4 text-sm text-muted-foreground">{failed ? '无法读取冻结的文件内容，重新打开审核后重试。' : '正在加载文件差异…'}</p>
  }
  const before = change.oldText ?? ''
  const after = change.newText ?? ''
  if (change.oldText === null && change.newText === null) {
    return <p className="p-4 text-sm text-muted-foreground">没有可显示的文本内容。</p>
  }
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto bg-background">
      {before.length + after.length > 100_000 ? (
        <div className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-2">
          <div className="min-w-0"><h4 className="mb-1 text-xs">任务开始时</h4><pre className="overflow-auto whitespace-pre text-xs">{before}</pre></div>
          <div className="min-w-0"><h4 className="mb-1 text-xs">隔离副本</h4><pre className="overflow-auto whitespace-pre text-xs">{after}</pre></div>
        </div>
      ) : (
        <ReactDiffViewer key={filePath} oldValue={before} newValue={after} splitView useDarkTheme={isDark}
          compareMethod={DiffMethod.LINES} leftTitle={change.oldText === null ? '无原文件' : '任务开始时'}
          rightTitle="隔离副本" styles={styles} />
      )}
    </div>
  )
}
