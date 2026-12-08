## ADDED Requirements

### Requirement: Ordinary file delivery SHALL distinguish format, production evidence and content checks

For an eligible explicit file request, the Harness MUST establish creation, modification or verification intent from the source user message. For creation or modification it MUST use bounded, authorized pre-run and stable completion observations. It MUST report observed changes separately from verified run-attributed writes and MUST NOT derive exact write attribution from a successful shell exit or assistant text. A passing content or format check MUST identify its actual scope. The Runner MUST verify supported explicit requirements deterministically and retain unsupported requirements as unverified. A result with an unresolved mandatory requirement MUST NOT claim full delivery. Results MUST appear in the conversation and MUST preserve independent Run execution status.

#### Scenario: An old valid file remains unchanged
- **WHEN** a user requests an updated named file and the Run finishes with the old contents and without matching write evidence
- **THEN** the receipt shows that fresh delivery was not verified, even if the file format checks pass.

#### Scenario: A file changes but contains a wrong explicit value
- **WHEN** a Run writes valid JSON with an incorrect field value that the user explicitly fixed in the task
- **THEN** the field check fails and the receipt shows its expected and observed values.

#### Scenario: The user requests verification of an existing file
- **WHEN** the requested file is read-only verification and its contents already satisfy the supported explicit requirements
- **THEN** the verification result reflects those checks without claiming new production.

#### Scenario: A file changes without exact write evidence
- **WHEN** the completion digest differs from the baseline in a shared workspace and the writer is not evidenced
- **THEN** the receipt reports the difference and leaves exact writer attribution unverified.

#### Scenario: A content requirement has no supported check
- **WHEN** a requested property cannot be checked from the authorized snapshots and implemented semantics
- **THEN** the receipt records the missing coverage and does not certify that property.
