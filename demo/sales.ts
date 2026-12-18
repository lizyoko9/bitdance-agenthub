export const channels = [
  { name: '官网', amount: 48000, orders: 240 },
  { name: '小程序', amount: 30000, orders: 150 },
  { name: '线下门店', amount: 18000, orders: 90 },
]

export const money = (value: number) => '¥' + value.toLocaleString('en-US')
export const sales = channels.reduce((sum, row) => sum + row.amount, 0)
export const orders = channels.reduce((sum, row) => sum + row.orders, 0)
export const share = (amount: number) => amount / sales * 100 + '%'
export const summary = `6 月销售额 ${money(sales)}，共 ${orders} 单，客单价 ${money(sales / orders)}。`

export const calculation = `客单价 = 销售总额 ÷ 订单量 = ${money(sales)} ÷ ${orders} = ${money(sales / orders)}`
export const report = (revised: boolean) => [
  '# 6 月渠道销售报告',
  '',
  summary,
  ...(revised ? ['', calculation] : []),
  '',
  '| 渠道 | 销售额 | 订单量 | 销售占比 |',
  '| --- | ---: | ---: | ---: |',
  ...channels.map(row => `| ${row.name} | ${money(row.amount)} | ${row.orders} | ${share(row.amount)} |`),
  '',
  '来源为 AgentHub 演示数据 sales.csv。',
  '',
].join('\n')
