## ADDED Requirements

### Requirement: Opted-in Custom Runs SHALL retain bounded request provenance

The Runner MUST be able to retain scoped, bounded records of the prepared model-visible projection. Each record MUST identify its Run, turn, model and input digest. Recoverable request snapshots MUST honor the retention and size limits. Provider credentials from configuration MUST stay outside the records.

#### Scenario: A prepared request is above the capture limit
- **WHEN** the projected request exceeds the snapshot quota
- **THEN** the diagnostic record reports the digest, size, and unavailable body
- **AND** request execution follows its existing admission policy.
