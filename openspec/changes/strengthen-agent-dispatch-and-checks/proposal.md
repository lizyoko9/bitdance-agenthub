## Why

并发写入追踪只记录 fs_write，两个 Bash 任务能无提示地覆盖文件。Flash 的实测又表明，模型即使提取了正确的值，重复填写引用和文件角色也会让两条校验规则失效。

## What Changes

- 为可安全隔离的并行写任务分配独立工作副本并核对变更，不具备条件的写任务互斥。
- 允许集合校验只提交意图，Hub 绑定唯一证据，歧义时保留未验证。
- 在本地记录任务执行尝试和计划审批，恢复安全的待审节点。等待用户提问答复时让出执行槽，原计划卡保留失败或阻塞原因。
- 长 Skill 增加按目录、按节读取。

## Capabilities

### New Capabilities

沿用现有能力。

### Modified Capabilities

- `orchestrator` 并行写保护、按任务跟踪尝试和等待调度。
- `persistence` 保存执行记录与待审计划。
- `delivery-validation` 从有限意图绑定集合校验。
- `tools` 分节加载长 Skill。
- `frontend` 在原任务卡内呈现阻塞信息。

## Impact

涉及 AgentRunner、隔离执行器、SQLite 自举、工具与客户端状态。保留正式验收、命令审批和模型预算，不添加依赖或管理页面。
