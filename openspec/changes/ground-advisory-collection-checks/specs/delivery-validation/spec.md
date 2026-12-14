## ADDED Requirements

### Requirement: Advisory collection checks SHALL use bounded source evidence

The ordinary Custom advisory generator SHALL be able to return source facts, constraints and deliverable references in the same response as its checks. The Hub SHALL verify these against the designated source, bound aliases and final snapshots before using them. Extracted records SHALL remain transient. The checks SHALL NOT grant formal acceptance, authorize writes, add requests or change eligibility for existing formal rules.

#### Scenario: One response describes the source and checks
- **WHEN** a generator returns a cited record, constraint and target binding
- **THEN** the Hub validates the source line, excerpt, values and binding and interprets only supported checks
- **AND** existing rule-only advisory responses still work.

#### Scenario: Invalid or incomplete evidence
- **WHEN** evidence is fabricated, ambiguous, unused, or insufficient to establish completeness
- **THEN** the affected checks remain unverified and cannot certify coverage
- **AND** unrelated valid suggestions remain eligible for advisory execution within shared limits.

#### Scenario: Keyed records and cross-file results
- **WHEN** a supported constraint requires unique keys, a match to source records, or agreement across declared collections
- **THEN** the Hub checks typed keys and values irrespective of row order and reports definite mismatches with a location
- **AND** an explicitly scoped Markdown section may be checked against a JSON collection using unambiguous entries, excluding examples and unrelated prose.

#### Scenario: Advice cannot expand scope
- **WHEN** new and existing advisory rules appear together
- **THEN** they share the same draft, request and execution bounds and cannot access undeclared inputs
- **AND** the formal validation grammar and stored evidence contract stay unchanged.
