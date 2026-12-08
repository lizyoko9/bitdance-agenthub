## MODIFIED Requirements

### Requirement: File tools SHALL enforce workspace boundaries

For ordinary conversations, `fs_read`, `fs_write`, and `bash` MUST resolve paths under the conversation effective cwd and reject access outside that tree. For an isolated task, `fs_read`, `fs_list`, `fs_write`, and `bash` MUST use the run-owned worker workspace as their project file boundary.

#### Scenario: Agent attempts path traversal
- **WHEN** a tool receives `../../.ssh/id_rsa`
- **THEN** the path check rejects the operation.

#### Scenario: The model alternates file tools and Bash in an isolated task
- **WHEN** one interface changes an allowed staged file
- **THEN** the other interface observes that exact change through the same workspace
- **AND** the original project remains unchanged.

### Requirement: Key bash commands SHALL require user approval

AgentHub MUST require explicit user approval before executing Bash commands that are not banned but can materially change dependencies, discard files, or affect host-level runtime state in ordinary workspaces. This approval gate MUST apply to AgentHub's `bash` tool and SDK command hooks where the adapter exposes a pre-execution permission callback. For isolated tasks, a command limited to the run-owned workspace can mutate that disposable copy. Any application of those changes to the source project MUST use the isolated changeset review. Existing banned commands MUST still be refused.

#### Scenario: Agent installs dependencies
- **WHEN** an agent requests `pnpm install` in an ordinary workspace
- **THEN** AgentHub records a pending bash command
- **AND** emits it through the conversation event stream
- **AND** executes the command only after user approval.

#### Scenario: An isolated task edits or builds in its copy
- **WHEN** the task uses an allowed command with only isolated effects
- **THEN** Bash runs against its disposable copy
- **AND** the Hub takes no source write action until changeset approval.

### Requirement: Review mode SHALL require write approval

In ordinary review mode, file write effects managed by AgentHub MUST create pending approvals instead of directly mutating workspace files. In an isolated task, file tools MAY write to the run-owned worker workspace and the original project MUST require explicit approval of the complete eligible changeset.

#### Scenario: Agent proposes a file write
- **WHEN** `fs_write` is called in ordinary review mode
- **THEN** AgentHub records a pending write
- **AND** waits for explicit user approval.

#### Scenario: Several staged edits complete
- **WHEN** an isolated task freezes a nonempty eligible changeset
- **THEN** the app provides one review bound to all of those changes.

## ADDED Requirements

### Requirement: The Hub SHALL bind isolated tools to the trusted task workspace

An explicit isolated task action SHALL support a single Custom Agent and a bound local project. The server MUST bind the selected workspace identity, worker and allowed tool set to the run before contacting the model. It MUST deny calls outside that set before dispatch or executable event publication and retain the denial. The model MUST NOT be able to choose a different workspace, worker configuration or tool grant. The isolated action MUST reject unavailable backends and unsupported run combinations before execution. File browser access initiated by the user SHALL retain its existing application scope.

#### Scenario: A provider returns a tool absent from the run's allowed set
- **WHEN** the adapter receives the unexpected call
- **THEN** AgentHub returns a denial and executes no side effects for the call.

### Requirement: The worker SHALL contain task processes and staged data

The worker MUST use a verified local immutable image, one run-owned bounded writable workspace, a read-only root filesystem, an unprivileged task identity and bounded process, memory, CPU, file and time resources. It MUST run with network disabled and receive a bounded eligible project snapshot. The original project, user home, host Docker socket, Hub data, private runner state and provider credentials MUST remain outside the task file view. The worker MUST preserve actual tool streams, termination and timeout observations and MUST NOT fall back to host execution. Aborted or timed-out runs MUST stop the actual task processes and retain cleanup status. Completion of an applicable review MUST require a quiesced and sealed snapshot.

#### Scenario: The backend cannot enforce a required boundary
- **WHEN** the isolated task is admitted or the worker cannot be sealed
- **THEN** the run reports the failed boundary
- **AND** the source cannot acquire an applicable review.

### Requirement: Source changes SHALL use a frozen and recoverable review

AgentHub MUST derive the review from the sealed workspace and its initial baseline, persist its exact manifest and bytes, and display all output changes or their unavailability. V1 SHALL allow regular UTF-8 additions and edits. Unsupported changes MUST prevent applying the changeset. Applying MUST require an authenticated approval of the exact manifest and revalidation of the original workspace identity and relevant paths before writes. Per-file atomic writes, a durable journal and an idempotent apply receipt MUST preserve truthful conflict and recovery status. Project artifact evidence MUST derive from verified applied changes. Rejecting or aborting MUST leave the source unchanged.

#### Scenario: The source file changed after the Agent started
- **WHEN** the user approves a changeset bound to the old baseline
- **THEN** AgentHub detects the conflict and applies no stale overwrite.

#### Scenario: Apply is interrupted after a source write
- **WHEN** the application restarts
- **THEN** the persisted journal reports or resolves incomplete application
- **AND** recovery preserves any newer user edits and never claims an unverified success.

### Requirement: The Bash-only profile SHALL be evaluated after workspace parity

The default isolated tool profile SHALL retain both Bash and structured file tools while isolation and review are verified. The Bash-only comparison SHALL restrict only the model-facing and runtime tool set for isolated test runs. It MUST use the same workspace, model, limits and validators as the comparison profile and report actual delivery results, tool and model requests, truncation and duration.

#### Scenario: An isolated Bash-only run edits files successfully
- **WHEN** the execution finishes and the workspace is sealed
- **THEN** the same review, approval and project artifact path observes the Bash changes.
