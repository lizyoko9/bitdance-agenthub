## ADDED Requirements

### Requirement: Custom adapters SHALL support opt-in in-Run context budgeting

The Custom adapter SHALL support explicit opt-in pre-request context budgeting. The `contextBudgetEnabled` option SHALL take precedence over `AGENTHUB_CUSTOM_CONTEXT_BUDGET` (`on` or `off`), and the default SHALL be off. The estimate MUST include system, history, current user content, tool schemas, within-Run exchanges, and an explicit image estimate. The budget MUST reserve output units separately. If disabled, existing model messages and request policy MUST be preserved.

#### Scenario: Tool outputs accumulate within one run

- **WHEN** an enabled Custom Run exceeds its estimated input budget
- **THEN** it drops older eligible complete assistant and tool exchanges in chronological order before making the next request
- **AND** the original persisted messages and tool evidence are unaffected.

#### Scenario: Tools return errors or reuse identifiers

- **WHEN** more than one tool runs in one exchange or a later assistant reuses a tool call identifier
- **THEN** all tool responses for a retained exchange stay adjacent to their original assistant message
- **AND** the latest exchange and most recent exchange with a tool error remain protected along with system, supplied history, and current user input.

#### Scenario: A protected request exceeds the budget

- **WHEN** the protected request estimate still exceeds the available input budget after eligible projection, or the initial request cannot fit
- **THEN** the adapter fails before transport with `context_budget_exhausted`
- **AND** the Runner reports failed while preserving earlier usage and unchanged tool outcomes.

#### Scenario: A large successful result shares a protected exchange with a failure

- **WHEN** the budget still cannot fit the retained exchanges and a successful native Bash result has a complete, unexpired archive
- **THEN** the projection may replace that result's inline preview with `contextCompacted: true`, its execution and truncation facts, and the original archive receipt
- **AND** it preserves the original call and result pairing, failed results and authoritative evidence
- **AND** the existing scoped archive reader can recover the omitted bytes.

#### Scenario: Evaluation uses a separate request-byte limit

- **WHEN** the projected request fits the estimated input budget but fails the evaluation request-byte policy
- **THEN** the existing evaluation budget failure semantics apply to that request.
