'use client'

import { Brain, Plus } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  STABLE_MEMORY_LIMITS,
  type StableMemoryAction,
  type StableMemoryCatalog,
  type StableMemoryRevision,
} from '@/shared/stable-memory'

const DATE_FORMAT = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function localDateTime(timestamp: number | null | undefined): string {
  if (timestamp == null) return ''
  const date = new Date(timestamp)
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

async function readResponse<T>(request: Promise<Response>): Promise<T> {
  const response = await request
  const data = await response.json()
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : '暂时无法访问会话记忆')
  return data as T
}

export function ConversationMemoryDialog({ conversationId }: { conversationId: string }) {
  const [open, setOpen] = useState(false)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant={open ? 'default' : 'ghost'} size="icon-sm" title="会话记忆" aria-label="会话记忆" />}>
        <Brain className="size-4" />
      </DialogTrigger>
      <DialogContent className="grid max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] gap-0 overflow-hidden p-0 sm:max-w-xl">
        <DialogHeader className="border-b px-4 py-3 pr-10">
          <DialogTitle>会话记忆</DialogTitle>
          <DialogDescription>经你保存的有效记忆会作为本会话普通 Custom Agent 任务的参考。</DialogDescription>
        </DialogHeader>
        {open && <MemoryPanel key={conversationId} conversationId={conversationId} />}
      </DialogContent>
    </Dialog>
  )
}

function MemoryPanel({ conversationId }: { conversationId: string }) {
  const base = `/api/conversations/${encodeURIComponent(conversationId)}/memory`
  const request = useRef<AbortController | null>(null)
  const [catalog, setCatalog] = useState<StableMemoryCatalog | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<StableMemoryRevision | 'new' | null>(null)
  const [history, setHistory] = useState<StableMemoryRevision[] | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void readResponse<StableMemoryCatalog>(fetch(base, { signal: controller.signal })).then((data) => {
      if (!controller.signal.aborted) setCatalog(data)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '读取会话记忆失败')
    })
    return () => controller.abort()
  }, [base, reload])
  useEffect(() => () => request.current?.abort(), [])

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      await action(controller.signal)
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '操作失败')
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null
        setBusy(false)
      }
    }
  }

  function write(action: StableMemoryAction) {
    void perform(async (signal) => {
      const { fact } = await readResponse<{ fact: StableMemoryRevision }>(fetch(base, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action),
      }))
      if (signal.aborted) return
      setCatalog((current) => current && ({ ...current, facts: [fact, ...current.facts.filter((saved) => saved.factId !== fact.factId)] }))
      setEditing(null)
      setHistory(null)
    })
  }

  function openHistory(fact: StableMemoryRevision) {
    setEditing(null)
    setHistory(null)
    void perform(async (signal) => {
      const { revisions } = await readResponse<{ revisions: StableMemoryRevision[] }>(fetch(
        `${base}?factId=${encodeURIComponent(fact.factId)}`, { signal },
      ))
      if (!signal.aborted) setHistory(revisions)
    })
  }

  const original = editing && editing !== 'new' ? editing : null
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const expiry = String(data.get('expiresAt') ?? '')
    const unchangedExpiry = original && localDateTime(original.expiresAt) === expiry
    const fields = {
      label: String(data.get('label') ?? ''),
      content: String(data.get('content') ?? ''),
      sourceMessageId: String(data.get('sourceMessageId') ?? '').trim() || null,
      expiresAt: unchangedExpiry ? original.expiresAt : (expiry ? new Date(expiry).getTime() : null),
    }
    write(original ? {
      action: 'revise', confirmed: true, factId: original.factId, expectedRevision: original.revision, ...fields,
    } : {
      action: 'save', confirmed: true, agentId: String(data.get('agentId') ?? '') || null, ...fields,
    })
  }

  const scope = (fact: StableMemoryRevision) => fact.agentId === null
    ? '会话内的所有 Agent'
    : (catalog?.agents.find((agent) => agent.id === fact.agentId)?.name ?? fact.agentId)

  return (
    <div className="space-y-4 overflow-y-auto px-4 py-4">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!catalog && (error
        ? <Button variant="outline" onClick={() => { setError(''); setReload((value) => value + 1) }}>重试</Button>
        : <p role="status" className="text-muted-foreground">正在读取记忆…</p>)}
      {catalog && <>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => { setEditing('new'); setHistory(null); setError('') }}>
          <Plus className="size-4" />新增记忆
        </Button>
        {editing && (
          <form key={original?.factId ?? 'new'} className="space-y-3 rounded-lg border p-3" onSubmit={save}>
            <label className="block space-y-1">名称
              <Input name="label" required maxLength={STABLE_MEMORY_LIMITS.labelChars} defaultValue={original?.label} />
            </label>
            <label className="block space-y-1">内容
              <Textarea name="content" required maxLength={STABLE_MEMORY_LIMITS.contentChars} defaultValue={original?.content} />
            </label>
            {original ? <p className="text-muted-foreground">作用范围为 {scope(original)}</p> : (
              <label className="block space-y-1">作用范围
                <select name="agentId" className="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm">
                  <option value="">会话内的所有 Agent</option>
                  {catalog.agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                </select>
              </label>
            )}
            <label className="block space-y-1">来源消息 ID（可选）
              <Input name="sourceMessageId" maxLength={128} defaultValue={original?.sourceMessageId ?? ''} />
            </label>
            <label className="block space-y-1">到期时间（可选）
              <Input name="expiresAt" type="datetime-local" defaultValue={localDateTime(original?.expiresAt)} />
            </label>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={busy}>确认保存</Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setEditing(null)}>取消</Button>
            </div>
          </form>
        )}
        {!catalog.facts.length && !editing && <p className="text-muted-foreground">暂无已保存的记忆。</p>}
        <ul className="space-y-2">
          {catalog.facts.map((fact) => (
            <li key={fact.factId} className="space-y-1 rounded-lg border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-medium">{fact.label}</span>
                <Badge variant="outline">v{fact.revision}</Badge>
                {fact.state === 'retired' && <Badge variant="secondary">已停用</Badge>}
              </div>
              <p className="whitespace-pre-wrap break-all">{fact.content}</p>
              <p className="text-xs text-muted-foreground">{scope(fact)}{fact.expiresAt && ` · ${DATE_FORMAT.format(fact.expiresAt)} 到期`}</p>
              {fact.sourceMessageId && <p className="break-all text-xs text-muted-foreground">来源消息 {fact.sourceMessageId}</p>}
              <div className="flex gap-1">
                {fact.state === 'active' && <>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setEditing(fact); setHistory(null); setError('') }}>编辑</Button>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => write({ action: 'retire', confirmed: true, factId: fact.factId, expectedRevision: fact.revision })}>停用</Button>
                </>}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => openHistory(fact)}>修订历史</Button>
              </div>
              {history?.[0]?.factId === fact.factId && (
                <ol className="mt-2 space-y-2 border-t pt-2 text-xs">
                  {history.map((revision) => (
                    <li key={revision.revision} className="space-y-1">
                      <p className="text-muted-foreground">v{revision.revision} · {DATE_FORMAT.format(revision.createdAt)}{revision.state === 'retired' ? ' · 停用' : ''}</p>
                      <p className="whitespace-pre-wrap break-all">{revision.label} · {revision.content}</p>
                    </li>
                  ))}
                </ol>
              )}
            </li>
          ))}
        </ul>
      </>}
    </div>
  )
}
