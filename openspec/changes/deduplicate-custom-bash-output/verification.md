# Custom Bash 去重离线验证

2026-12-14，基线 `effd02a`。本次没有发出真实模型请求。

## 传输回归

- 原生 Bash 和本机禁网隔离容器均运行真实命令，用模拟模型响应检查下一次请求。对唯一非空流补回 `output` 后，结果必须与原始事件完全一致。
- 原生路径同时核对 SQLite 消息、SSE 和模型请求快照。去重不标记为超预算压缩。
- 运行 `pnpm test src/server/adapters/custom-agent-adapter.test.ts src/server/bash-stream-transport.integration.test.ts eval/context-memory/mixed-bash-context-budget.integration.test.ts` 可复核主要断言。隔离测试 `src/server/isolated-workspace-session.integration.test.ts` 另外需要本机已固定的隔离镜像。

## 历史请求估算

读取本机 2026-11-18 至 11-19 留存的 TraceTrial 原生执行日志，排除 `offline-recognition` 目录。按消息 ID 和工具调用 ID 关联 Bash 事件，调用 `projectCustomToolResult` 并逐条断言原值未变，省略字段的结果可完整重建。

| 样本 | 请求次数 | Bash 回执 | 可去重 | 原请求字节 | 估算减少字节 | 比例 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 全部 17 组，74 个 Run | 463 | 178 | 93 | 10,994,870 | 251,558 | 2.29% |
| 其中 L2 三组 | 51 | 46 | 25 | 3,413,935 | 193,006 | 5.65% |

45 条失败回执全部保留原值。分母是请求记录中 `bodyBytes` 的和。工具值先转成消息文本，再作为字符串编码到请求 JSON，故按两次 JSON 序列化后的 UTF-8 字节差，乘以同一 Run 中后续请求数。只计算原调用序列中重复正文的变化，不计更短的工具说明、跨 Run 历史、模型行为变化或额外预算裁剪。结果不能换算成实测 token、费用或任务通过率。
