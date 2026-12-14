## MODIFIED Requirements

### Requirement: Deliverable validation SHALL be explicitly requested

The system SHALL provide scoped conversation operations to select user requirements and workspace inputs, request a validation draft from an existing Custom Agent configuration, review and activate an immutable revision, and validate current delivery files using an explicitly selected eligible revision. A user MAY explicitly bind an eligible revision to a formal single-Agent delivery request. Ordinary file runs MAY automatically perform source-based advisory checks under the bounded source policy. Only explicitly qualified rules SHALL grant formal acceptance.

#### Scenario: The user submits files for validation
- **WHEN** the user selects a saved plan and explicitly validates the files
- **THEN** the system checks the named current snapshots and returns per-check and overall delivery outcomes
- **AND** no generation request is made for reuse.

#### Scenario: An Agent updates an intermediate draft
- **WHEN** an Agent writes an intermediate output file or completes a message outside eligible source-based delivery
- **THEN** the system does not trigger generation or mark the deliverable accepted.

## ADDED Requirements

### Requirement: Ordinary Custom delivery SHALL track designated sources and report bounded advisory checks

The built-in ordinary single Custom file flow SHALL recognize a single explicitly designated workspace Markdown or text source from the current request or configured Agent instructions. The system MUST bind it to an initial safe snapshot and a complete matching read in this run. Only source excerpts, declared target bindings and the restricted evaluator grammar MAY be provided to a tool-free child of the same run. Generated checks MUST remain advisory and SHALL never change the original acceptance, write permissions or correction decisions.

#### Scenario: A designated source contains a business constraint
- **WHEN** the ordinary file task has finished writing and the authorized source was read completely, is stable and fits the input bounds
- **THEN** the Hub may use at most one child request, zero retries, 45 seconds and 4096 output tokens to propose bounded rules
- **AND** it evaluates those rules on the final target snapshots, with traceable source lines, digest, generator provenance, check outcomes and counts separate from the primary receipt.

#### Scenario: There is insufficient evidence
- **WHEN** the source is ambiguous, unread, too large, changed or unavailable, generation fails, a rule has no valid provenance or a source requirement is uncovered
- **THEN** affected evidence is unverified and cannot certify completion
- **AND** the ordinary file checks still run unless cancelled.

#### Scenario: An unrelated or restricted run executes
- **WHEN** source checks are disabled or the request lacks an explicit source, uses an evaluation adapter, a child, a formal revision, an isolated workspace or a group conversation
- **THEN** no automatic generation is requested and existing budgets and validation paths are preserved.

#### Scenario: A child is cancelled or emits a tool
- **WHEN** the parent aborts or the generator attempts a tool call
- **THEN** the child stops without executing tools or creating active rules and no stale advisory pass is published.
