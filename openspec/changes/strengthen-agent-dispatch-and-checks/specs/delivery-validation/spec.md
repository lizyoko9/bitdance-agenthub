## ADDED Requirements

### Requirement: Advisory intent binding SHALL require unique source evidence

Collection intents MAY omit mechanically derivable fields. The Hub MUST require unique grounded bindings before running the existing bounded evaluator and MUST NOT loosen formal validation.

#### Scenario: Old or short collection suggestion
- **WHEN** file roles, source constraint and record spans are uniquely supported
- **THEN** the Hub binds them without a second request and checks the existing snapshots.

#### Scenario: Conflicting evidence
- **WHEN** facts cannot be proven, a target is outside scope or multiple mappings fit
- **THEN** that check remains unverified without preventing other valid checks.
