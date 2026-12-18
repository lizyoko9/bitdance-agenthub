import { useState } from 'react'
import { Check, CircleCheck, CodeXml, Download, FileCode2, FileSpreadsheet, Star, Truck } from 'lucide-react'

import { buttonVariants } from '@/components/ui/button'
import type { Scenario, Stage } from './playback'
import { calculation, channels, money, orders, report, sales, share } from './sales'
import './results.css'

const exercises = [
  ['两数之和', '哈希表', '简单'],
  ['有效的括号', '栈', '简单'],
  ['合并区间', '排序', '中等'],
  ['最长回文子串', '动态规划', '中等'],
  ['反转链表', '链表', '简单'],
  ['滑动窗口最大值', '单调队列', '困难'],
  ['岛屿数量', '图遍历', '中等'],
  ['接雨水', '双指针', '困难'],
]

function toggle(items: number[], id: number) {
  return items.includes(id) ? items.filter(n => n !== id) : [...items, id]
}

function Practice({ revised }: { revised: boolean }) {
  const [done, setDone] = useState([0, 1, 4])
  const [stars, setStars] = useState<number[]>([])
  const [favorites, filterFavorites] = useState(false)
  const [level, setLevel] = useState('全部')
  const progress = Math.round(done.length / exercises.length * 100)
  const filtered = exercises.map(([title, tag, difficulty], id) => ({ title, tag, difficulty, id }))
    .filter(item => (level === '全部' || item.difficulty === level)
      && (!revised || !favorites || stars.includes(item.id)))
  return <>
    <div className="result-hero">
      <div>
        <div className="result-title"><CodeXml size={18} />CodeSprint</div>
        <h2>算法练习计划</h2>
        <p aria-live="polite">已完成 {done.length} / {exercises.length} 题</p>
      </div>
      <div className="progress-circle">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle cx="50" cy="50" r="43" stroke="#ffffff33" />
          <circle cx="50" cy="50" r="43" stroke="#90eedc" pathLength="100" strokeLinecap="round"
            strokeDasharray={done.length / exercises.length * 100 + ' 100'} />
        </svg>
        <strong>{progress}%</strong>
      </div>
    </div>
    <div className="result-controls" role="group" aria-label="筛选题目">
      {['全部', '简单', '中等', '困难'].map(option =>
        <button key={option} type="button" aria-pressed={level === option} onClick={() => setLevel(option)}>{option}</button>)}
      {revised && <button type="button" className="favorites" aria-pressed={favorites}
        onClick={() => filterFavorites(!favorites)}><Star size={13} />只看收藏</button>}
    </div>
    <ul className="exercise-list">
      {filtered.map(({ title, id, tag, difficulty }) => <li key={title}>
        <button type="button" aria-pressed={done.includes(id)} aria-label={'完成 ' + title}
          onClick={() => setDone(toggle(done, id))}>
          <span className="exercise-box">{done.includes(id) && <Check size={12} strokeWidth={3.5} />}</span>
          <span><strong>{title}</strong><small>{tag}</small></span>
          <span className="exercise-level" data-level={difficulty}>{difficulty}</span>
        </button>
        {revised && <button type="button" className="star-toggle" aria-pressed={stars.includes(id)}
          aria-label={'收藏 ' + title} onClick={() => setStars(toggle(stars, id))}>
          <Star size={17} fill={stars.includes(id) ? 'currentColor' : 'none'} />
        </button>}
      </li>)}
    </ul>
    {filtered.length === 0 && <p className="result-note">暂无符合条件的收藏。关闭「只看收藏」后，点击题目旁的星标即可收藏。</p>}
  </>
}

function shipping(amount: number, fixed: boolean) {
  const free = fixed ? amount >= 100 : amount > 100
  return free ? 0 : 8
}

function Repair({ stage, revised }: { stage: Stage; revised: boolean }) {
  const amounts = revised ? [50, 99.99, 100, 100.01] : [99.99, 100, 100.01]
  const [amount, setAmount] = useState(100)
  const fixed = stage === 'done'
  const fee = shipping(amount, fixed)
  const status = { plan: '当前版本', running: '检查中', review: '待审批', declined: '已保留原版', done: '已应用' }
  return <>
    <div className="result-label"><Truck size={18} />订单试算</div>
    <h2>满 ¥100 免邮</h2>
    <div className="result-controls" role="group" aria-label="订单金额">
      {amounts.map(value => <button key={value} type="button" aria-pressed={amount === value}
        onClick={() => setAmount(value)}>{money(value)}</button>)}
    </div>
    <dl className="receipt" aria-live="polite">
      <div><dt>商品金额</dt><dd>{money(amount)}</dd></div>
      <div><dt>当前运费</dt><dd data-testid="current-shipping" className={fee && amount === 100 ? 'extra-fee' : ''}>{money(fee)}</dd></div>
      <div><dt>合计</dt><dd>{money(amount + fee)}</dd></div>
    </dl>
    <div className="diff-block">
      <div className="result-label"><FileCode2 size={15} />shipping.js<small>{status[stage]}</small></div>
      <code>− return total &gt; 100 ? 0 : 8</code>
      {stage !== 'plan' && <code>+ return total &gt;= 100 ? 0 : 8</code>}
    </div>
    {fixed ? <>
      <div className="result-label"><CircleCheck size={17} />复测通过</div>
      <table><thead><tr><th>商品金额</th><th>原运费</th><th>新运费</th></tr></thead>
        <tbody>{amounts.map(value => <tr key={value}><td>{money(value)}</td>
          <td>{money(shipping(value, false))}</td><td>{money(shipping(value, true))}</td>
        </tr>)}</tbody>
      </table>
    </> : <p className="result-note">切换订单金额，查看当前运费。只有批准修改并完成复测后，试算才会使用新规则。</p>}
  </>
}

function Sales({ stage, revised }: { stage: Stage; revised: boolean }) {
  const [source, showSource] = useState(false)
  const ready = stage === 'done'
  return <>
    <div className="result-label"><FileSpreadsheet size={17} />sales.csv<small>6 月 · 示例数据</small></div>
    {ready && <div className="result-controls">
      <button type="button" aria-pressed={!source} onClick={() => showSource(false)}>销售概览</button>
      <button type="button" aria-pressed={source} onClick={() => showSource(true)}>原始明细</button>
    </div>}
    {ready && !source ? <>
      <div className="sales-total"><p>销售总额</p><strong>{money(sales)}</strong>
        <p>{orders} 单 · 客单价 {money(sales / orders)}</p>
      </div>
      {revised && <p className="result-note">{calculation}</p>}
      <h2>渠道占比</h2>
      {channels.map(row => <div className="sales-bar" key={row.name}>
        <div>{row.name}<strong>{money(row.amount)}</strong><span>{share(row.amount)}</span></div>
        <div><span style={{ width: share(row.amount) }} /></div>
      </div>)}
    </> : <>
      <h2>原始明细</h2>
      <table><thead><tr><th>渠道</th><th>销售额</th><th>订单量</th></tr></thead>
        <tbody>{channels.map(row => <tr key={row.name}><td>{row.name}</td>
          <td>{money(row.amount)}</td><td>{row.orders}</td>
        </tr>)}</tbody>
      </table>
    </>}
    {ready ? <a className={buttonVariants({ className: 'mt-6 w-full' })} href={'data:text/markdown;charset=utf-8,' + encodeURIComponent(report(revised))}
      download="sales-report.md"><Download size={16} />下载报告</a>
      : <p className="result-note">执行计划后可查看渠道占比，下载核对后的 Markdown 报告。</p>}
  </>
}

export function Results({ scenario, stage, revised }: { scenario: Scenario; stage: Stage; revised: boolean }) {
  return <div className="result-card">
    {scenario === 'practice' && <Practice revised={revised} />}
    {scenario === 'repair' && <Repair key={String(revised)} stage={stage} revised={revised} />}
    {scenario === 'sales' && <Sales stage={stage} revised={revised} />}
  </div>
}
