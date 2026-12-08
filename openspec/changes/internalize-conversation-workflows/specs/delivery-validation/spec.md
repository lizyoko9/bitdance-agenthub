## ADDED Requirements

### Requirement: The Harness SHALL check explicitly declared file deliveries during completion

On an eligible ordinary Run, the Harness MUST bind only unambiguous file targets explicitly requested by the user. On normal completion, it MUST check fresh authorized snapshots with supported deterministic checks and record the scope and evidence in the conversation. A successful file check MUST identify which checks passed and MUST NOT certify unverified business rules. Existing formal rules MUST continue to use revision eligibility and exact task binding. Automatic checks MUST add no model requests or request the user to select versions.

#### Scenario: The user requests an explicit JSON deliverable
- **WHEN** an eligible Run completes an explicitly named JSON output
- **THEN** the Harness records presence and syntax outcomes for the checked snapshot after the producer's writes.

#### Scenario: There is no identifiable deliverable
- **WHEN** the user continues ordinary conversation without naming a clear file deliverable
- **THEN** the Harness completes the conversation turn without attaching a file check or a formal verdict.
