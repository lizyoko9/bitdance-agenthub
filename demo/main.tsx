import { createRoot } from 'react-dom/client'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRight, ArrowUpRight, BookOpen, Bug, ChartNoAxesCombined, Check, ChevronRight,
  CodeXml, Download, Eye, FileChartColumn, FileDiff, Files, GitBranch, Laptop,
  LoaderCircle, MessageSquare, PencilLine, Play, RotateCcw, X,
} from 'lucide-react'

import { AgentAvatar } from '@/components/agent-avatar'
import { DispatchPlanCard } from '@/components/dispatch-plan-card'
import { MessageBubble, MessageHeader } from '@/components/message-bubble'
import { PartList } from '@/components/message-parts'
import { Button, buttonVariants } from '@/components/ui/button'
import { projectExecutions, setExecutionOpen } from '@/lib/execution-fold'
import { subscribeUiCommand } from '@/lib/ui-command-events'
import { useAppStore, useMessagesForConversation } from '@/stores/app-store'
import { agents, conversationId, coordinator, planFor, playback, scenarios, type Scenario, type Stage } from './playback'
import { revisePlan, startDemo } from './plan'
import { Results } from './results'
import { summary } from './sales'
import './style.css'

const repository = 'https://github.com/lizyoko9/bitdance-agenthub'
const download = repository + '/releases/tag/desktop-5332892'
const cases: Scenario[] = ['practice', 'repair', 'sales']
const icons = { practice: CodeXml, repair: Bug, sales: ChartNoAxesCombined }
const previewIcons = { practice: Laptop, repair: FileDiff, sales: FileChartColumn }

function currentCase() {
  return cases.find(key => '#' + key === window.location.hash) ?? 'practice'
}

function App() {
  const [scenario, select] = useState<Scenario>(currentCase)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const onHashChange = () => select(currentCase())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  return (
    <div className="demo-shell">
      <aside className="demo-side">
        <div className="demo-brand"><span className="demo-mark" />AgentHub</div>
        <span className="side-label">体验场景</span>
        <nav aria-label="体验场景">
          {cases.map(key => {
            const Icon = icons[key]
            return (
              <a href={'#' + key} key={key} data-testid={'case-' + key}
                aria-current={key === scenario ? 'page' : undefined}>
                <span className={'case-icon ' + key}><Icon size={19} /></span>
                <span><strong>{scenarios[key].label}</strong><small>{scenarios[key].caption}</small></span>
              </a>
            )
          })}
        </nav>
        <div className="side-bottom">
          <a href={repository + '/blob/main/README.zh-CN.md'} target="_blank" rel="noreferrer">
            <BookOpen size={16} />使用文档<ArrowUpRight size={14} />
          </a>
          <a href={repository} target="_blank" rel="noreferrer">
            <GitBranch size={16} />GitHub 仓库<ArrowUpRight size={14} />
          </a>
          <div className="side-download">
            <strong>在本地运行 AgentHub</strong>
            <p>连接模型，操作自己的项目和文件。</p>
            <a className={buttonVariants({ className: 'w-full' })} href={download} target="_blank" rel="noreferrer">
              <Download size={15} />下载桌面版
            </a>
            <small>macOS · Apple Silicon 预览版</small>
          </div>
        </div>
      </aside>
      <Session key={scenario + attempt} scenario={scenario} restart={() => setAttempt(n => n + 1)} />
    </div>
  )
}

function Avatar({ id }: { id: string }) {
  const agent = agents[id]
  return <div className="demo-avatar" title={agent.name}><AgentAvatar agent={agent} /></div>
}

function ChatRow({ id, children }: { id: string; children: ReactNode }) {
  return <div className="chat-row">
    <Avatar id={id} />
    <div className="chat-copy">
      <MessageHeader name={agents[id].name} />
      <MessageBubble>{children}</MessageBubble>
    </div>
  </div>
}

function Transcript() {
  const messages = useMessagesForConversation(conversationId)
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set())
  const { rows, byMessage } = useMemo(() => projectExecutions(messages, new Set(), open), [messages, open])
  return rows.map(message => (
    <ChatRow id={message.agentId ?? coordinator} key={message.id}>
      <PartList agentMessage conversationId={conversationId} parts={message.parts}
        streaming={message.status === 'streaming'} executions={byMessage.get(message.id)}
        onToggleExecution={group => setOpen(previous => setExecutionOpen(previous, [group], !group.expanded))} />
    </ChatRow>
  ))
}

function Session({ scenario, restart }: { scenario: Scenario; restart: () => void }) {
  const info = scenarios[scenario]
  const PreviewIcon = previewIcons[scenario]
  const [phase, setPhase] = useState<Stage | 'retest'>('plan')
  const stage = phase === 'retest' ? 'running' : phase
  const [revised, setRevised] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [showResult, setShowResult] = useState(false)
  const thread = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const plan = planFor(scenario, revised)
  const team = [...new Set([coordinator, ...plan.map(step => step.agentId)])]
  const dispatch = useAppStore(state => state.dispatchesByRunId[coordinator])
  const cancelled = dispatch?.reviewStatus === 'rejected'
  const revising = editing && dispatch?.pendingPlanId === editing
  const paused = stage === 'review' || stage === 'declined'
  const tail = useAppStore(state => state.messageIdsByConv[conversationId]?.at(-1))
  const lastMessage = useAppStore(state => tail ? state.messages[tail] : null)
  const next = cases[(cases.indexOf(scenario) + 1) % cases.length]

  useLayoutEffect(() => {
    startDemo(scenario)
    const unsubscribe = subscribeUiCommand(command => {
      if (typeof command !== 'string' && command.type === 'revise-plan' && command.conversationId === conversationId) {
        setEditing(command.planId)
      }
    })
    const stop = useAppStore.subscribe((state, previous) => {
      const before = previous.dispatchesByRunId[coordinator]
      const after = state.dispatchesByRunId[coordinator]
      if (before?.reviewStatus === 'pending' && after?.reviewStatus === 'approved') {
        follow.current = true
        setPhase('running')
      }
    })
    return () => {
      unsubscribe()
      stop()
    }
  }, [scenario])

  useEffect(() => {
    if (phase !== 'running' && phase !== 'retest') return
    const timeline = playback(scenario, revised, phase === 'retest', summary)
    const timers = timeline.actions.map(({ at, event }, index) => window.setTimeout(() => {
      useAppStore.getState().applyEvent(event)
      if (index === timeline.actions.length - 1) setPhase(timeline.next)
    }, at))
    return () => timers.forEach(id => window.clearTimeout(id))
  }, [phase, scenario, revised])

  useLayoutEffect(() => {
    const node = thread.current
    if (node && follow.current && stage !== 'plan') node.scrollTop = node.scrollHeight
  }, [lastMessage, stage, showResult])

  return <main className="demo-session" data-testid="demo-session" data-stage={stage} data-result={showResult}>
    <header className="demo-top">
      <div className="session-title"><h1>{info.title}</h1>
        <div className="team">{team.map(id => <Avatar key={id} id={id} />)}</div>
      </div>
      <div className="demo-tools">
        <span className="replay-label"><Play size={12} fill="currentColor" />模拟回放</span>
        <button type="button" className="restart" data-testid="restart" onClick={restart} title="重新体验" aria-label="重新体验">
          <RotateCcw size={15} /><span>重新体验</span>
        </button>
        <a href={download} target="_blank" rel="noreferrer" className="mobile-only" aria-label="下载桌面版"><Download size={16} /></a>
      </div>
    </header>
    <div className="mobile-switch">
      <button type="button" aria-pressed={!showResult} onClick={() => setShowResult(false)}><MessageSquare size={15} />协作对话</button>
      <button type="button" data-testid="show-result" aria-pressed={showResult} onClick={() => setShowResult(true)}><PreviewIcon size={15} />{info.result}</button>
      <a href={repository} className="mobile-source" target="_blank" rel="noreferrer" aria-label="AgentHub 源码和使用文档">
        <span className="demo-mark" />AgentHub
      </a>
    </div>
    <div className="demo-columns">
      <section className="chat" aria-label="协作对话">
        <div className="chat-scroll" ref={thread} onScroll={event => {
          const el = event.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64
        }} onClickCapture={event => {
          if ((event.target as Element).closest('summary, [data-testid="execution-toggle"]')) follow.current = false
        }}>
          <MessageBubble isUser className="user-brief">
            <PartList conversationId={conversationId} parts={[{ type: 'text', content: info.prompt }]} />
          </MessageBubble>
          <ChatRow id={coordinator}>
            <PartList agentMessage conversationId={conversationId}
              parts={[{ type: 'text', content: revised ? info.updated : info.response }]} />
            {dispatch && <div className="mt-3" data-testid="demo-plan">
              <DispatchPlanCard conversationId={conversationId} dispatch={paused ? {
                ...dispatch,
                taskReasons: { retest: stage === 'review' ? '等待你批准修改' : '修改已拒绝，复测已暂停' },
              } : dispatch} />
            </div>}
          </ChatRow>
          <Transcript />
          {stage === 'review' && <div className="review-box">
            <strong><FileDiff size={16} />shipping.js</strong>
            <code>− return total &gt; 100 ? 0 : 8</code><code>+ return total &gt;= 100 ? 0 : 8</code>
          </div>}
          {stage === 'declined' && <p className="demo-hint">已拒绝。计算规则未修改，仍可重新审核。</p>}
        </div>
        <footer className="chat-footer">
          {cancelled && <Button type="button" variant="outline" onClick={restart}>
            <RotateCcw size={15} />重新查看计划
          </Button>}
          {revising && <div className="choice">
            <div><PencilLine size={14} />修改计划<button type="button" className="quiet" onClick={() => setEditing(null)}>取消</button></div>
            <button type="button" data-testid="use-revision" className="revision" autoFocus onClick={() => {
              revisePlan(editing, scenario, !revised)
              setRevised(!revised)
              setEditing(null)
            }}>{revised ? '恢复原计划' : info.revision}<ChevronRight size={16} /></button>
          </div>}
          {stage === 'plan' && !cancelled && !revising && <div className="footer-note"><Eye size={16} />预设案例演示，不调用模型或执行本地命令</div>}
          {stage === 'running' && <div role="status" className="footer-note"><LoaderCircle className="animate-spin" size={16} />正在回放协作过程</div>}
          {stage === 'review' && <>
            <Button type="button" data-testid="decline" variant="outline" onClick={() => setPhase('declined')}><X size={15} />拒绝</Button>
            <Button type="button" data-testid="approve" onClick={() => {
              follow.current = true
              setPhase('retest')
            }}><Check size={15} />批准并复测</Button>
          </>}
          {stage === 'declined' && <Button type="button" variant="outline" onClick={() => setPhase('review')}>重新审核</Button>}
          {stage === 'done' && <>
            <Button type="button" className="mobile-only" onClick={() => setShowResult(true)}><Files size={15} />查看结果</Button>
            <a className={buttonVariants({ variant: 'outline' })} href={'#' + next}>{scenarios[next].label}<ArrowRight size={15} /></a>
          </>}
        </footer>
      </section>
      <section className="demo-output" aria-label={info.result}>
        <header><PreviewIcon size={17} /><strong>{info.result}</strong>
          <span>{cancelled ? '已取消' : stage === 'done' ? '已交付' : scenario === 'practice' ? '效果示例' : scenario === 'repair' ? '示例项目' : '示例数据'}</span>
        </header>
        <div className="result-inset">
          {cancelled ? <div className="result-card" role="status">
            <p>计划已取消，没有执行任何任务。</p>
            <Button type="button" variant="outline" className="mt-3 mobile-only" onClick={restart}>
              <RotateCcw />重新查看计划
            </Button>
          </div> : <Results scenario={scenario} stage={stage} revised={revised} />}
        </div>
      </section>
    </div>
  </main>
}

createRoot(document.getElementById('root')!).render(<App />)
