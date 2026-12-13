# Conversation Context

## Purpose

Defines cross-run history serialization, pinned message injection, and context compaction. Detailed context rules live in `specs/13-conversation-context.md`.

## Requirements

### Requirement: Custom agents SHALL receive bounded chat history

CustomAgentAdapter runs MUST receive serialized conversation history within a model-aware token budget for ordinary user turns.

#### Scenario: Conversation has long history
- **WHEN** AgentRunner builds adapter input
- **THEN** it trims history to fit the model context window and output reserve.

### Requirement: SDK agents SHALL use session resume plus summaries

Claude Code and Codex adapters SHALL rely on SDK session continuation and may receive AgentHub context summaries prefixed to new user prompts.

#### Scenario: Codex session continues
- **WHEN** a conversation already has a cached Codex thread id
- **THEN** CodexAdapter resumes the thread instead of replaying full chat history.

### Requirement: Pinned messages SHALL be preserved in context

Pinned messages MUST remain available to context construction even when older unpinned history is summarized or trimmed.

#### Scenario: User pins a message
- **WHEN** context is built after compaction
- **THEN** the pinned message is represented separately from the summary.

### Requirement: Sub-agent prompts SHALL not duplicate global history

Orchestrator-dispatched child runs MUST use their isolated task prompt and skip generic conversation history injection.

#### Scenario: Orchestrator dispatches a child task
- **WHEN** `overridePrompt` is set
- **THEN** AgentRunner does not call `buildHistoryFor` for that child run.

### Requirement: Context compaction SHALL clear SDK sessions

Compacting conversation history MUST clear SDK session caches whose internal state no longer matches the database history.

#### Scenario: Conversation is compacted
- **WHEN** compaction writes a new summary and deletes old messages
- **THEN** Claude Code and Codex session ids for that conversation are cleared.

### Requirement: A dispatch SHALL preserve approved task constraints across stages

AgentRunner MUST carry the triggering text and approved revision history within the current dispatch. Child retries, remediation planning and aggregation MUST distinguish self-reports, observed command outcomes and pending checks. State MUST NOT authorize work, replace an acceptance gate or cross task versions.

#### Scenario: The initial request falls out of recent history
- **WHEN** additional messages displace the trigger or the trigger is pinned
- **THEN** each child prompt has one dedicated source for the triggering request and its approved revisions without injecting a second copy from recent or pinned messages.

#### Scenario: Plan review is repeated
- **WHEN** users request successive revisions before approval
- **THEN** planning retains relevant earlier feedback in order and only feedback associated with an approved plan proceeds to execution
- **AND** rejected drafts cannot change the accepted summary.

#### Scenario: Claimed success conflicts with an execution result
- **WHEN** a child reports success and one of two identical required commands in different directories fails
- **THEN** the task progress distinguishes that failed observation from the other success and from the child's claim
- **AND** a new version of the task cannot inherit that prior success.

### Requirement: Custom SHALL provide bounded request-local file task progress

For automatically recognized single-agent file tasks, ordinary and isolated Custom tool loops MUST keep a run-local view of targets and outstanding checks. Execution observations MUST NOT assert content acceptance. An optional progress message MUST be at most 2048 UTF-8 bytes and MUST NOT expose raw output or change stored exchanges.

#### Scenario: A tool chain runs long
- **WHEN** two or more tool batches have run and budget permits
- **THEN** a request may contain one current progress note with the original user request intact
- **AND** subsequent requests replace the note, preserving the actual request projection and raw events.

#### Scenario: A note would displace evidence or interfere with correction
- **WHEN** the normal budget has insufficient remaining space or correction or an explicit evaluation request policy is active
- **THEN** the note is omitted without dropping another exchange, changing the request limit or issuing an extra call.
