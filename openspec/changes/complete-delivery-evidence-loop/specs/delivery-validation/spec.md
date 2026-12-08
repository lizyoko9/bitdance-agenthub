## ADDED Requirements

### Requirement: The Hub SHALL distinguish candidate validation from source application

The Hub SHALL validate explicitly named files in an isolated task against bounded snapshots derived from that task's initial staged files and its trusted sealed worker output. The conversation SHALL identify the result as applying to the isolated candidate. The project apply outcome SHALL continue to derive from approval and application of the exact manifest.

#### Scenario: A Bash-only task produces a valid candidate
- **WHEN** an isolated Bash-only task changes a named file and the sealed bytes meet the bounded checks
- **THEN** the Hub records the isolated candidate check
- **AND** the source project is still subject to the existing changeset review.

#### Scenario: Candidate bytes violate a user requirement
- **WHEN** the sealed file is syntactically valid but violates an explicit supported content requirement
- **THEN** the candidate check reports failure independently of any apply receipt.

### Requirement: Formal named production SHALL prove current-run output

A bound formal create or update request with explicitly named files SHALL check both the qualified contents and the named production evidence before accepting the delivery. The system SHALL attest only digests from the stable qualified final snapshot that match same-run applied writes. Manual and explicitly read-only validation SHALL continue to assess the selected snapshot.

#### Scenario: Existing files satisfy the formal content rules
- **WHEN** a formal named update leaves its target unchanged
- **THEN** a new content receipt does not certify that update as delivered.

#### Scenario: A formal verification checks existing files
- **WHEN** a user asks to verify rather than produce the named files
- **THEN** the qualified checks can pass without any write.

### Requirement: Ordinary Custom delivery MAY perform one bounded correction

The Hub MAY request one correction within an ordinary Custom Run after a normal model stop when a stable check finds definite format or content failure in a changed, attributable draft. The correction MUST fit the same request and tool constraints, MUST limit writes to those drafts, and MUST use the normal write boundary. The Hub SHALL recheck the final snapshots after correction. Missing evidence alone MUST NOT trigger a correction.

#### Scenario: The run fixes a wrong field in its draft
- **WHEN** an eligible correction replaces the checked bytes with an attributable valid output
- **THEN** the final receipt reflects the verified corrected bytes.

#### Scenario: No remaining turn or attributable draft exists
- **WHEN** the run reaches its request limit or the only issue is unverifiable provenance
- **THEN** no correction call is made and the existing evidence determines the verdict.
