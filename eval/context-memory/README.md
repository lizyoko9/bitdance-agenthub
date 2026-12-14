# AgentHub 上下文和驻留内存离线基线

2026-11-25，北京时间。本地 HEAD 为 `466d087`，使用当时工作区的 Custom Adapter、ConversationService、AgentRunner 和 EventBus。Node 24.13.1，macOS arm64。两项测量在各自的 Vitest fork 运行。只使用合成文本和临时 SQLite，模型 transport 全部本地脚本化，真实模型请求为 0。

## 如何复跑

```bash
probe_dir="$(mktemp -d "$PWD/.agenthub-data/context-memory-t01.XXXXXX")"
AGENTHUB_CONTEXT_MEMORY_OUT="$probe_dir" node node_modules/vitest/vitest.mjs run eval/context-memory \
  --pool=forks --execArgv=--expose-gc --no-file-parallelism
```

两个 JSON 记录请求和工具结果大小、消息数、粗估 token、RSS、heapUsed、external 与 arrayBuffers。运行采样在请求发送之前、审批等待、Run 终态和下一事件循环的显式 GC 后进行。EventBus 采样在每一阶段显式 GC。二者均只记录数值和固定场景标识。请求 token 以序列化 JSON 的字符数除以 4 估算，适合比较同一模拟的规模变化。模型实际计量与本机内存另行看待。

## 同一 Custom Run

每组跑 3 次。读取组每个 Run 有 16 次工具调用和 17 次脚本响应。并发组每次运行 3 个独立会话。先用一次小读取预热。正式样本共 24 个 Run、270 次脚本响应，SDK 请求观察与 transport 体积逐项相等。

| 场景 | 首次 → 末次请求 | 单 Run 累计请求字节 | heapUsed 最高采样 | 每批 GC 后 heapUsed |
| --- | ---: | ---: | ---: | --- |
| 128 B 文件，串行 | 3,768 → 14,438 B | 154,688 B | 45.52 MiB | 38.19 / 38.26 / 38.32 MiB |
| 48,000 B 文件，串行 | 3,768 → 780,422 B | 6,665,552 B | 70.23 MiB | 39.16 / 39.95 / 40.75 MiB |
| 48,000 B 文件，三路并发 | 3,768 → 780,422 B | 6,665,552 B | 134.59 MiB | 43.32 / 45.61 / 47.95 MiB |

三组模型消息数均从 2 增至 34，每个成功工具结果都留在后续请求中。两种文件读取的首个工具结果分别为 439 B 和 48,313 B，末次完整请求的粗估分别为 3,434 和 194,930 tokens。峰值是采样点的最大值。比较时要保留 Vitest、计量解析、已启动会话和共享 EventBus 带来的开销。

本轮并发组 RSS 最高 311.08 MiB，最后一批 GC 后为 272.95 MiB，arrayBuffers 回到约 0.04 MiB。串行大读取和并发大读取的 GC 后 heapUsed 逐批上升。测量期间全局回放窗口继续持有事件，SQLite 也持续保留会话。这里量到了固定负载下的驻留增长和瞬时分配，没做对象级 retained-heap attribution。

审批组每次拟写 96,000 B。批准落盘，拒绝和取消都不落盘，三个分支的 pending store 在终态均清空。批准与拒绝各发送 2 次脚本请求，取消只发第一次。虽然拒绝结果只有 41 B，下一次请求仍有约 100 KB，因为保留了原 assistant 写入参数。这也是后续 T02 要按整个工具交换处理上下文的理由。

## 事件回放

以固定的 8,192 B 合成 delta，比较 1 路和 8 路交错会话。第 10,001 条事件触发裁减，文本回放从 10,000 条降到 5,000 条。单路的 GC 后 heapUsed 从 8.49 MiB 增至 89.81 MiB，裁减后降至 49.20 MiB，取消订阅后仍为 49.24 MiB。整个临时总线失去引用并 GC 后降至 8.55 MiB，RSS 仍约 196.59 MiB。8 路在同一总量的堆内存曲线相近。真实 resync 投影函数在样本快照边界后保留 9 条，输入队列为 17 条。

生产使用长寿命的全局总线，断开一个订阅会解除 listener，回放仍由总线持有。这个结果提供了 T04 检查字节预算的依据。浏览器堆、DOM 和 HTTP 流背压没有在这个 Node 基线中测量。

### T04 事件回放字节预算对照

EventBus 改为保留发布时的 JSON 快照后，在同一实现中对照仅按条数裁剪和默认 32 MiB 的序列化事件预算。两组复用上面的 8,192 B 合成 delta，并分别运行 1 路和 8 路交错会话。下表的 heapUsed 为两种会话数的显式 GC 后采样范围。

| 采样点 | 仅条数，驻留事件数 | 加字节预算，驻留事件数 | 仅条数 heapUsed | 加字节预算 heapUsed |
| --- | ---: | ---: | ---: | ---: |
| 发布第 10,000 条后 | 10,000 | 4,021 | 89.16–89.22 MiB | 41.14–41.15 MiB |
| 发布第 10,001 条后 | 5,000 | 4,021 | 49.10–49.16 MiB | 41.15–41.16 MiB |

第 10,001 条后，每个默认组保留 33,547,205 B 的 UTF-8 JSON payload。在线订阅收到全部 10,001 条事件，超出补发窗口的游标触发 resync。相同快照边界下，待应用的 17 条事件仍只选中 9 条。32 MiB 是回放正文预算，采样的进程堆数值还包含总线结构、测试框架和其他对象。这组压力测量使用合成数据，真实模型请求为 0。

用开头的命令可复跑。定点运行 `eval/context-memory/event-retention.test.ts` 时生成 `event-retention.json` 和 `event-replay-byte-budget.json`。本次回执保存在 `.agenthub-data/event-replay-byte-budget.0a56tp/`。

## 对象何时失去持有者

| 对象 | 活动期间 | 终态之后 |
| --- | --- | --- |
| 模型消息与临时请求 JSON | Custom 循环持有工具调用和结果，SDK 每次组装请求体 | Run 结束后局部变量失去作用域。事件、落库 parts 和其他引用各有自己的生命周期。 |
| 流式 parts 和回放事件 | Runner 使用延迟 flusher 写 SQLite，EventBus 暂存原生事件 | 终态 flush 后 SQLite 保留消息；回放事件按全局窗口淘汰。 |
| 文件审批 | PendingWrites 保存写入内容和 resolver | 批准、拒绝和取消移除 pending 项；已发布的事件仍由回放窗口管理。 |
| 前端消息和恢复队列 | Zustand 按会话存消息，resync 期间暂存到达事件 | 快照同步后恢复队列清空；已加载的对话数据仍按 store 生命周期驻留。 |
| 附件和产物 | 附件与产物有各自的持久化入口。图像可能在模型请求中物化为 data URL，读取产物会把正文带入工具结果。 | 常规历史可保留引用占位。图片与产物的堆开销未纳入本次纯文本压力测量。 |

[Custom 工具循环](../../src/server/adapters/custom-agent-adapter.ts#L89) · [消息写入合并](../../src/server/message-parts-flusher.ts#L22) · [回放缓存](../../src/server/event-bus.ts#L41) · [审批存储](../../src/server/pending-writes.ts#L22) · [前端状态](../../src/stores/app-store.ts#L37) · [恢复队列](../../src/components/stream-provider.tsx#L40)

本轮原始采样保存在 `.agenthub-data/context-memory-t01.iRGLPb/`。复跑记录在 `.agenthub-data/context-memory-t01-repeat.PZyJGt/`，各组的首末请求体积一致，两个测量与相关回归一共通过 72 项。数据支持先解决 Run 内请求增长，并保留 T04 的服务端回放字节问题作为独立待办。

## T02 同一 Run 的预算对照

用上面的命令也会运行 `context-budget-comparison.test.ts`。保持 16 次真实文件读取、同一工具集和串行会话，每组 3 个 Run，交替使用关闭与开启选项。另做一组带缺文件错误的配对。每个 Run 都实际经过 ConversationService 和 Runner，模型 transport 使用脚本响应。

| 成功读取样本 | 关闭预算 | 开启预算 |
| --- | ---: | ---: |
| 首次请求 | 3,788 B | 3,788 B |
| 末次请求 | 780,876 B | 489,468 B |
| 单 Run 累计请求体积 | 6,669,644 B | 5,649,716 B |
| 末次消息数 | 34 | 22 |
| 末次估算输入 tokens | 195,031 | 122,173 |
| 单 Run 脚本响应与工具调用 | 17 / 16 | 17 / 16 |

开启后末次请求体积下降 **37.3%**，累计请求体积下降 **15.3%**。开启组的末次估算低于 123,392-token 输入预算。带错误的配对验证了第 2 轮错误观察和最新第 16 轮工具结果仍保留，已记录的原生工具结果及内容校验值保持一致。共 8 个 Run 正常结束，136 次脚本响应，零真实模型请求。

另有回归验证保护内容超额时会在 transport 之前产生 `context_budget_exhausted`，已获得的 usage 和工具结果继续保留，实际请求字节门独立生效。原始对照记录保存在 `.agenthub-data/context-memory-t02.O5QJEj/context-budget-comparison.json`。共享 EventBus、SQLite 和测量顺序会影响驻留数据，这次对照只据请求体积量化收益。真实任务质量与用量仍待独立受控验证。

### T02 与 T03 同批成功归档和失败诊断

同一次 assistant 工具交换发出三条 Bash 调用。两条成功命令分别输出 41,678 B 和 44,882 B 的合成 stdout，目标 JSON 记录位于字节偏移 41,600 和 44,800，超过内联预览范围。第三条命令以 23 退出并提供短 stderr 诊断。脚本使用注册表内的 `gpt-4` 配置产生 3,584 个估算输入 token 的固定预算，所有 SDK 请求都由本地脚本响应。

| 同一工具批次 | T02 关闭，T03 开启 | T02 开启，T03 开启 | T02 开启，T03 关闭 |
| --- | ---: | ---: | ---: |
| 批次完成后的实际请求体 | 49,407 B | 6,207 B | 发送前停止 |
| 批次完成后的估算输入 tokens | 12,330 | 1,531 | 发请求前耗尽 |
| 实际 Bash 与回读工具调用 | 7 | 7 | 3 |
| 找回的目标记录 | 2 | 2 | 0 |
| 终态 | complete | complete | context_budget_exhausted |

归档开启时，脚本只根据实际工具回执发起两次搜索，再各读最多 512 B。启用 T02 后，两条成功回复保留原调用 ID 和完整归档回执，失败 JSON 逐字段保持一致。测试还校验了原生结果、源日志 SHA-256、命中偏移、回读字节和最终答案。对关闭 T02 组的实际完整请求重放旧的整组保留逻辑，估算无法通过同一预算。新策略下第二个请求的字节数减少 87.4%。真实模型请求和出站网络请求均为 0。

```bash
probe_dir="$(mktemp -d "$PWD/.agenthub-data/mixed-bash-context.XXXXXX")"
AGENTHUB_CONTEXT_MEMORY_OUT="$probe_dir" pnpm exec vitest run \
  eval/context-memory/mixed-bash-context-budget.integration.test.ts
```

原始回执位于 `.agenthub-data/mixed-bash-context.cLrjVe/mixed-bash-context-budget.json`。

## T03 产物分页对照

2026-11-25，在同一条 SQLite 产物上比较完整读取和自动分页。原始 JSON 为 111,052 B，含多字节字符和 JSON 转义。两组均关闭 T02，使用真实 Custom Adapter、工具注册表和 `read_artifact`，模型端由本地脚本响应。开启组从上一页的实际回执取 SHA-256 与字节偏移，按这两个值续读至 EOF，验证逐字节重建和模型收到的结果与原生工具结果一致。

| 指标 | 完整读取 | 自动分页 |
| --- | ---: | ---: |
| 第一次读取的工具结果 JSON | 111,149 B | 19,718 B |
| 第一次读取后的模型请求 | 133,812 B | 27,579 B |
| 读完整份的工具调用 / 脚本请求 | 1 / 2 | 7 / 8 |
| 读完整份的累计请求体积 | 135,208 B | 741,341 B |

首次读取后的请求约小 79.4%。单页的 16 KiB 限制针对原始片段，结果 JSON 和请求还包含封装及转义。全量续读时，后续请求在关闭 T02 的条件下会重复发送先前各页，因而累计体积增加。此版本每页仍从 SQLite 读取完整原文并计算摘要。样本测量的是传输体积和续读正确性，真实模型请求为 0。

复跑时使用新目录，运行 `read-artifact.integration.test.ts` 并通过 `AGENTHUB_CONTEXT_MEMORY_OUT` 指定回执输出目录。

```bash
probe_dir="$(mktemp -d "$PWD/.agenthub-data/context-memory-t03.XXXXXX")"
AGENTHUB_CONTEXT_MEMORY_OUT="$probe_dir" node node_modules/vitest/vitest.mjs run \
  src/server/tools/read-artifact.integration.test.ts
```

本次原始回执保存在 `.agenthub-data/context-memory-t03.83y9Oz/artifact-page-comparison.json`。

## T03 Bash 超长输出归档与定点回读

2026-11-25。源为同一组 6,240,313 字节的合成日志。正文中的两条目标记录分别位于 stdout 的 2,600,028 和 stderr 的 2,600,025 字节偏移处。命令用真实 Bash 路径执行，以 23 退出。两组的内联预览都没有目标记录。用 `tiktoken` 0.14.0 的公开 `o200k_base` 词表对两条原始流计量，共 3,513,177 tokens。这个值是代理计量，未验证等同于 Luna 的实际分词。Luna 官方公布的窗口为 1,050,000 tokens。 [模型窗口](https://developers.openai.com/api/docs/models/gpt-6-luna)

| 脚本化对照 | 关闭归档 | 开启归档 |
| --- | ---: | ---: |
| 命令退出 / 工具结果 | 23 / 失败 | 23 / 失败 |
| 找回预览之外的值 | 0 / 2 | 2 / 2 |
| 工具调用 / 本地脚本响应 | 1 / 2 | 5 / 4 |
| 最大单条模型请求 | 24,863 B | 29,821 B |
| 累计模型请求 | 28,512 B | 88,430 B |

开启组通过真实 Custom Adapter 和工具注册表搜索两条流。得到偏移后各读取 512 B，内容与独立固定样本一致。归档回执中两条流的长度和 SHA-256 与源文件一致。脚本只消费实际工具回复，真实模型请求为 0。这项测试覆盖长原文中证据的定位、回读和可用性。开启组增加了请求与传输，通用跨页推理效果需要独立任务来测。

```bash
probe_dir="$(mktemp -d "$PWD/.agenthub-data/bash-output-offline.XXXXXX")"
AGENTHUB_CONTEXT_MEMORY_OUT="$probe_dir" AGENTHUB_BASH_OUTPUT_REAL=0 \
  node node_modules/vitest/vitest.mjs run eval/context-memory/bash-output-reading.integration.test.ts \
  --pool=forks --no-file-parallelism -t 'offline paired'
```

原始离线回执、合成数据和分词计量保存在 `.agenthub-data/bash-output-offline-proof.meuAiQ/`。

新的回执在工具被夹具拒绝时记录 `fixtureToolDenial`，包含工具类别和枚举原因。未获准的其他工具统一标为 `other`，字段只包含预先定义的值。

真实 Luna 对照每组尝试发送首个请求。关闭组直接连接超时，未收到 HTTP 响应。用不带凭据的探针确认本机直连失败、代理可达后，经代理发送此前尚未发送的开启组，服务端返回 HTTP 429。保留两份原始记录，两个分组均未执行 Bash、未生成任务答案、未收到 token 用量。归档和回读效果来自上面的离线对照。

### DeepSeek V4.1 Flash 真实对照

2026-11-25 20:01（北京时间）。归档关闭和开启各执行一次，模型均为 `deepseek-flash`。请求使用 `reasoning_effort: 'none'`、`max_tokens: 1024`，并在实际 SDK 请求体上验证这两个值。两条原始流的 SHA-256 与前次样本一致。用官方 1017 版本的 tokenizer 对两条原文独立编码，共 **3,584,919 tokens**，其中 stdout 为 1,791,743、stderr 为 1,793,176，单条流均超过公开模型配置的 1,048,576-token 窗口。 [官方 tokenizer](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/blob/08c8657f02291e11b6f6b63e0e16014f8e748518/tokenizer.json) · [窗口配置](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017/blob/08c8657f02291e11b6f6b63e0e16014f8e748518/config.json)

| 真实对照 | 关闭归档 | 开启归档 |
| --- | ---: | ---: |
| 模型终态 | 后续动作被夹具策略拦截 | 模型主动结束 |
| 目标证据 | 预览无目标，未交付最终答案 | 两条正确，来源和偏移均正确 |
| Bash 状态 | 退出 23，工具失败 | 退出 23，工具失败 |
| HTTP 请求 / 实际工具调用 | 2 / 1 | 4 / 5 |
| 累计请求体积 | 28,539 B | 88,853 B |
| 最大单次请求 | 24,897 B | 30,055 B |
| 输入 tokens（含缓存命中） | 13,884 | 43,357 |
| 缓存命中输入 tokens | 1,024 | 29,568 |
| 输出 tokens | 143 | 704 |

六次 HTTP 均返回 200，均为首发。两组都只运行一次固定 Bash。开启组先执行两次搜索，再各回读 512 B，回读内容及归档 SHA-256 与独立样本一致。关闭组的具体被拒动作未写入回执，基线因此没有答案可评分。按官方空闲时段单价与返回用量估算合计约 **¥0.031**。这次验证的是同一个模型能否从超窗口日志中定点找回预览缺失的两条证据。 [计费单价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)

真实请求、离线核验和分词回执保存在 `.agenthub-data/bash-output-deepseek.26ovXq/`。离线重现可在上文命令中设置 `AGENTHUB_BASH_OUTPUT_PROVIDER=deepseek`。

## P1 文件任务进度提示的离线对照

2026-12-14，北京时间。六道任务各跑两次，交替先开或先关提示。每组使用独立会话，复用同一临时工作区路径并重置初始文件。真实执行 ConversationService、AgentRunner、Custom 适配器、文件工具、SQLite 记录、交付检查与一次补救。模型回复按题目和轮次固定，真实模型请求为 0。

```bash
mkdir -p .agenthub-data
out="$(mktemp -d "$PWD/.agenthub-data/p1-pairs.XXXXXX")"
AGENTHUB_CONTEXT_MEMORY_OUT="$out" pnpm test eval/context-memory/file-task-progress-comparison.test.ts
cat "$out/file-task-progress.json"
```

对照组只在进入适配器时移除 `fileTaskPlan`。两组的 Runner 都保留完整验收计划和补救权限。显式 `requestPolicy` 按现有契约会关闭提示，因此这里由离线 transport 限制请求体大小。每次运行最多 6 次模拟请求、5 次工具调用、单次 32 KiB、累计 96 KiB，请求声明输出上限 1,024 tokens。T02 开启，使用本地 `gpt-4` 的 8K 预算配置制造上下文压力。

| 场景 | 每组请求 / 工具 | 提示所在轮次 | 增加字节 | 估算增加 tokens | 两组实测结果 |
| --- | ---: | --- | ---: | ---: | --- |
| 单批写入 | 2 / 1 | 无 | 0 | 0 | 首稿通过 |
| 早期写入后连续读取两个大文件 | 4 / 3 | 3、4 | 1,026 | 258 | 第四轮只剩最后一条工具回执，开启组仍携带先前写入的标记 |
| 缺少布尔字段 | 4 / 3 | 3 | 513 | 129 | 补齐 ready 后通过 |
| 首次读取失败 | 4 / 3 | 3、4 | 855 | 210 | 提示保留一次工具失败，Markdown 标题验收通过 |
| 两份文件中一份数值错误 | 4 / 3 | 3 | 580 | 144 | count 从 2 改到 1，仍不等于 3，JSON 失败、Markdown 通过 |
| 超长转义值 | 4 / 3 | 3 | 1,083 | 191 | 提示省略 pattern，完整验收仍定位到 $.pattern，补救后通过 |

每组共 22 次模拟请求、16 次真实工具调用。逐请求移除唯一的临时提示后，请求体完全一致。工具回执和最终验收记录一致。请求体合计从 155,925 B 增至 159,982 B，增加 4,057 B（2.60%）。绝对体积包含本机工作区路径，复跑时以同一对照内的差值为准。使用 T02 的消息估算方法，七条提示合计约 932 tokens，未获取供应商计量。

独立检查从磁盘读取 7 份文件，核对 13 项固定字段和标题。两组首稿各遗漏 1 项、值错误 2 项，补救后各剩 1 项错误，均被拦住。另有裁剪回归验证同一份四项要求的提示从保留一项改善为保留三项。以上结果验证了信息可见性、开销及验收边界。固定回复无法测出真实模型是否会因此减少遗漏。
