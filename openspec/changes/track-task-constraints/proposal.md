## Why

最近消息可能挤掉触发本轮派发的用户要求。多次修订只留下最后一条意见，子任务重试和重新规划也缺少逐项验收状态。长工具链裁剪后，单 Agent 难以知道哪些交付条件仍待验证。

## What Changes

- Harness 在一次调度中保存原始文本、已批准计划的修订和证据摘要，供子任务、续跑、补救和聚合使用。
- 复用单 Agent 的明确文件交付计划，在 Custom 多轮工具执行中提供有界的进度提示。
- 保持现有验收、工具权限、模型调用上限及聊天界面不变。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `conversation-context` 为当前任务维护有来源的进度，在请求边界按预算呈现。

## Impact

影响 AgentRunner、Custom 请求构造和相关离线测试。无新依赖、SQL、公开事件、用户配置或额外模型请求。
