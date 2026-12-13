## Why

Custom 会逐轮把 Bash 单流正文同时放进具名流和合并字段。每次后续请求都会重复传输这段文本，提前消耗上下文和请求体预算。

## What Changes

- **BREAKING** 仅在 Custom 发给模型的成功 Bash 回执中，允许省略与唯一非空流逐字相同的 `output`。具名流、执行状态和归档引用保持原值。
- 原始事件、持久化、SDK、预览、评分和失败回执保持原样。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `adapters` 限定工具值完整传输规则的例外及边界测试。

## Impact

涉及 Custom 工具消息序列化及模型可见的工具说明。无新配置、依赖、存储迁移或模型请求。
