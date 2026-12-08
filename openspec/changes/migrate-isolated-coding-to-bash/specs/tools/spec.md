## ADDED Requirements

### Requirement: Isolated coding SHALL use a run-owned Bash tool

An explicitly isolated single Custom coding task MUST retain the agent's permission boundary, advertise only Bash for project operations, and execute it in the verified worker. The server MUST refuse ineligible grants before starting the task. Only a trusted internal comparison may request the legacy file tools. The original project's apply operation SHALL require approval of a sealed changeset.

#### Scenario: A read-only role attempts an isolated coding task
- **WHEN** a role lacks the pre-existing write or Bash grant and has no explicit isolated edit permission
- **THEN** the coding entry refuses the request before model or command execution.

#### Scenario: Isolated edit is the only workspace grant
- **WHEN** a non-orchestrator Custom agent has explicit isolated edit permission and no ordinary project tools
- **THEN** it can edit a disposable copy using Bash while ordinary tool dispatch cannot execute host Bash or file tools.

#### Scenario: The owner revokes isolated project editing
- **WHEN** the agent's explicit isolated edit permission is false
- **THEN** isolated coding admission and pending source writeback refuse even when its ordinary tools include Bash and file writes.

#### Scenario: A caller requests extra tools
- **WHEN** a public coding request or a model tool call names a structured file tool
- **THEN** it does not gain executable access to that tool.

### Requirement: Isolated Bash SHALL expose bounded stream readback

For a truncated result the worker MUST report the availability and completeness of retained stream data, permit Bash to read retained bytes during that worker's lifetime, and exclude them from source review. Retention MUST be bounded and MUST preserve stdout and stderr provenance.

#### Scenario: The tail of a command result lies outside the inline preview
- **WHEN** retained stream bytes include that tail
- **THEN** Bash can retrieve it without repeating the command and the continued read does not create a project change.

### Requirement: Isolated Bash deliveries SHALL support scoped correction

An eligible changed, attributable draft which fails a deterministic content or format check MAY receive one correction request after a normal model stop within the existing run budgets. The Hub MUST validate the corrected snapshot and discard the attempt if any unrelated file changes, the candidate cannot be verified, or a target still fails. Candidate correction MUST NOT write to the original project.

#### Scenario: A correction changes another file
- **WHEN** the repair fixes a requested field and modifies an unrelated project file
- **THEN** the initial draft and its original check remain the candidate for review.

#### Scenario: A correction satisfies the target and the review is approved
- **WHEN** only eligible target bytes change and the final checks pass
- **THEN** the review describes the corrected bytes and only explicit approval can apply them.
