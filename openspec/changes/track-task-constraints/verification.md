# 任务约束追踪离线验证

基线为 `7f6ba8a`。仅叠加本轮改动的副本中，启用本地禁网隔离镜像后，919 项测试通过，16 项跳过。类型检查、ESLint 和 OpenSpec 严格校验通过。以下用例使用模拟模型响应，工具与消息链路按用例运行，未发送真实模型请求。

## 调度

在旧实现上可复现第二次修订丢失第一次意见、置顶触发消息重复和续跑缺少逐项进度。使用 `src/server/agent-runner-scheduling.integration.test.ts` 运行会话、审批与子任务。三项行为修复后，另检查补救提案被拒、修订未产生计划、同一 ID 更换契约、跳过的下游任务，以及两个目录中同一条 Node 命令一败一成后再次执行。

下面是用 `renderTaskProgress` 构造的示例，子任务自报通过，主管实际观测到前端失败。工具输出正文没有复制到该块。

```xml
<task_progress>
Only command outcomes are supervisor observations. Criteria are child reports. Respect the task status.
  <task id="verify" status="failed" gates="on">
    <command cwd="frontend" status="failed">pnpm test</command>
    <command cwd="backend" status="succeeded">pnpm test</command>
    <criterion status="reported_pass">Checks pass</criterion>
  </task>
</task_progress>
```

## 文件交付

在 `src/server/delivery-validation-service.integration.test.ts` 中，用户要求生成 report.json 且 week 必须等于 2026-W48。模型先后写入空对象和错误周次。第三次请求列出两次工具成功、观察到写入、周次仍待核对。结束校验后，第四次请求只带原有受限补救反馈，修改为正确周次后通过。消息表没有新增进度消息，T05 保存的第三次请求与实际请求一致。

按同一用户要求、两次写入回执调用 `CustomFileTaskProgress.message()`，该例正文为 363 个 UTF-8 字节，序列化消息及分隔符为 437 字节。开销由目标与要求决定，每次上限 2,048 字节。T02 开关两种状态都覆盖预算不足时的请求对照。另用本地禁网隔离工作区验证 Bash 调用不会冒充目标文件的写入回执。

这些结果证明请求构造、证据隔离和原有验收路径的行为。尚未测量真实模型是否更少遗漏任务、额外 token 或最终通过率。SDK 自身的线程恢复、历史记忆和问答处理维持原有行为。
