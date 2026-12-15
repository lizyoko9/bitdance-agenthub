## ADDED Requirements

### Requirement: Dispatch attempts and review checkpoints SHALL survive a restart

Local SQLite MUST record attempt identities, outcomes and review state, scoped to a conversation. Only a validated pending initial plan with explicit user action MAY resume after process loss.

#### Scenario: An earlier attempt finishes late
- **WHEN** a newer attempt exists for the same task
- **THEN** the earlier result cannot settle the new attempt.

#### Scenario: Approval is interrupted
- **WHEN** a first-round plan awaiting review is reloaded
- **THEN** its original context is checked and stale or already resolved approvals cannot authorize execution
- **AND** the Hub does not silently reissue a tool call or model request.
