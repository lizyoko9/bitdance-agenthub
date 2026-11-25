'use client'

import { BookOpenCheck } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import type {
  SkillCandidateCatalog, SkillCandidateDraft, SkillCandidateRequest, SkillCandidateView,
} from '@/shared/skill-candidates'
import {
  SKILL_CATEGORY_MAX, SKILL_DESCRIPTION_MAX, SKILL_INSTRUCTION_MAX, SKILL_NAME_MAX, validateSkillDraft,
} from '@/shared/skill-validation'

const SELECT_CLASS = 'h-8 w-full min-w-0 rounded-lg border border-input bg-background px-2 text-sm focus-visible:outline-ring'
const DATE_FORMAT = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
type CandidateAction = (body: SkillCandidateRequest) => Promise<void>

async function requestCandidateData<T>(url: string, signal: AbortSignal, body?: SkillCandidateRequest): Promise<T> {
  const response = await fetch(url, body
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }
    : { cache: 'no-store', signal })
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(typeof result?.error === 'string' ? result.error : '候选 Skill 请求失败')
  }
  return response.json() as Promise<T>
}

export function ConversationSkillCandidatesDialog({ conversationId }: { conversationId: string }) {
  const [open, setOpen] = useState(false)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant={open ? 'default' : 'ghost'} size="icon-sm" title="候选 Skill" aria-label="候选 Skill" />}>
        <BookOpenCheck className="size-4" />
      </DialogTrigger>
      <DialogContent className="grid max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle>候选 Skill</DialogTitle>
          <DialogDescription>从已通过正式验收的 Run 创建草稿，审核后发布到技能库。</DialogDescription>
        </DialogHeader>
        {open && <SkillCandidatePanel key={conversationId} conversationId={conversationId} />}
      </DialogContent>
    </Dialog>
  )
}

function SkillCandidatePanel({ conversationId }: { conversationId: string }) {
  const url = `/api/conversations/${encodeURIComponent(conversationId)}/skill-candidates`
  const mutation = useRef<AbortController | null>(null)
  const [catalog, setCatalog] = useState<SkillCandidateCatalog | null>(null)
  const [sourceId, setSourceId] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void requestCandidateData<SkillCandidateCatalog>(url, controller.signal).then((data) => {
      if (!controller.signal.aborted) setCatalog(data)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法读取候选 Skill')
    })
    return () => controller.abort()
  }, [url, loadAttempt])

  useEffect(() => () => mutation.current?.abort(), [])

  const perform: CandidateAction = async (body) => {
    if (mutation.current) return
    const controller = new AbortController()
    mutation.current = controller
    setPending(true)
    setError('')
    setNotice('')
    try {
      const saved = await requestCandidateData<SkillCandidateView>(url, controller.signal, body)
      if (controller.signal.aborted) return
      setCatalog((current) => current && ({
        ...current,
        candidates: [saved, ...current.candidates.filter(({ id }) => id !== saved.id)],
      }))
      setSelectedId(saved.id)
      setNotice({
        create: '已打开此 Run 的候选草稿',
        revise: '草稿已保存',
        publish: '此版本已发布到技能库，可在技能库中分配',
        retire: '已停用此发布版本',
      }[body.action])
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法保存候选 Skill')
    } finally {
      mutation.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  }

  const selected = catalog?.candidates.find(({ id }) => id === selectedId) ?? catalog?.candidates[0]
  const source = catalog?.sources.find(({ runId }) => runId === sourceId) ?? catalog?.sources[0]
  const latest = selected?.revisions[0]

  return (
    <div className="grid gap-4 overflow-y-auto px-4 py-4">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {notice && <p role="status" className="text-muted-foreground">{notice}</p>}
      {catalog ? (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid min-w-0 flex-1 gap-1">
              <span className="font-medium">验收已通过的 Run</span>
              <select className={SELECT_CLASS} value={source?.runId ?? ''} onChange={(event) => setSourceId(event.target.value)} disabled={!source || pending}>
                {!source && <option value="">暂无可生成草稿的 Run</option>}
                {catalog.sources.map((row) => (
                  <option value={row.runId} key={row.runId}>{row.title} · {DATE_FORMAT.format(row.finishedAt)}</option>
                ))}
              </select>
            </label>
            <Button type="button" variant="outline" disabled={!source || pending} onClick={() => {
              if (source) void perform({ action: 'create', runId: source.runId })
            }}>生成草稿</Button>
          </div>
          {selected && latest && (
            <>
              <label className="grid gap-1 border-t pt-3">
                <span className="font-medium">候选 Skill</span>
                <select className={SELECT_CLASS} value={selected.id} onChange={(event) => setSelectedId(event.target.value)} disabled={pending}>
                  {catalog.candidates.map((row) => (
                    <option value={row.id} key={row.id}>{row.revisions[0]?.draft.name ?? row.id} · {DATE_FORMAT.format(row.createdAt)}</option>
                  ))}
                </select>
              </label>
              <SkillCandidateEditor
                key={`${selected.id}:${latest.revision}`} candidate={selected} perform={perform} pending={pending}
              />
            </>
          )}
        </>
      ) : !error && <p role="status">正在读取候选 Skill…</p>}
      {error && (
        <Button type="button" variant="ghost" className="justify-self-start" disabled={pending} onClick={() => {
          setError('')
          setNotice('')
          setLoadAttempt((attempt) => attempt + 1)
        }}>刷新列表</Button>
      )}
    </div>
  )
}

function SkillCandidateEditor({ candidate, pending, perform }: {
  candidate: SkillCandidateView
  pending: boolean
  perform: CandidateAction
}) {
  const latest = candidate.revisions[0]
  const [draft, setDraft] = useState(latest.draft)
  const [reviewed, setReviewed] = useState(false)
  const dirty = JSON.stringify(latest.draft) !== JSON.stringify(draft)
  const valid = !validateSkillDraft(draft)

  const update = (field: keyof SkillCandidateDraft, value: string) => {
    setDraft((current) => ({ ...current, [field]: value }))
    setReviewed(false)
  }

  return (
    <div className="grid gap-3">
      <details className="rounded-lg border p-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer font-medium">来源证据 · 草稿 v{latest.revision}</summary>
        <dl className="mt-2 grid gap-1 break-all sm:grid-cols-[6rem_1fr]">
          <dt>Run</dt><dd>{candidate.runId}</dd>
          <dt>验收回执</dt><dd>{candidate.receiptId}</dd>
          <dt>交付规则版本</dt><dd>{candidate.deliveryRevisionId}</dd>
          <dt>证据摘要</dt><dd>{candidate.evidenceDigest}</dd>
        </dl>
      </details>
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
        <label className="grid gap-1">名称
          <Input value={draft.name} maxLength={SKILL_NAME_MAX} disabled={pending} onChange={(event) => update('name', event.target.value)} />
        </label>
        <label className="grid gap-1">分类
          <Input value={draft.category} maxLength={SKILL_CATEGORY_MAX} disabled={pending} onChange={(event) => update('category', event.target.value)} />
        </label>
      </div>
      <label className="grid gap-1">描述
        <Input value={draft.description} maxLength={SKILL_DESCRIPTION_MAX} disabled={pending} onChange={(event) => update('description', event.target.value)} />
      </label>
      <label className="grid gap-1">指令
        <Textarea value={draft.instruction} rows={9} maxLength={SKILL_INSTRUCTION_MAX} disabled={pending}
          onChange={(event) => update('instruction', event.target.value)} />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" disabled={pending || !dirty || !valid} onClick={() => void perform({
          action: 'revise', candidateId: candidate.id, expectedRevision: latest.revision, draft,
        })}>保存新版本</Button>
        {!latest.skillId && (
          <>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={reviewed && !dirty} disabled={pending || dirty}
                onChange={(event) => setReviewed(event.target.checked)} />
              我已审核草稿 v{latest.revision}
            </label>
            <Button type="button" disabled={pending || dirty || !reviewed} onClick={() => void perform({
              action: 'publish', candidateId: candidate.id, expectedRevision: latest.revision, reviewed: true,
            })}>发布到技能库</Button>
          </>
        )}
      </div>
      {candidate.revisions.some(({ skillId }) => skillId) && (
        <div className="grid gap-2 border-t pt-3">
          <h3 className="font-medium">发布记录</h3>
          <ul className="grid gap-2">
            {candidate.revisions.filter(({ skillId }) => skillId).map(({ revision, draft, publishedAt, retiredAt }) => (
              <li key={revision} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-words">v{revision} · {draft.name} · {retiredAt !== null
                  ? '已停用' : (publishedAt === null ? '已发布' : DATE_FORMAT.format(publishedAt))}</span>
                {retiredAt === null && (
                  <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void perform({
                    action: 'retire', candidateId: candidate.id, revision,
                  })}>停用 v{revision}</Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
