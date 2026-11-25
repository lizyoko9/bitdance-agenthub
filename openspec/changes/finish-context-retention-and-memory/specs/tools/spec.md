## ADDED Requirements

### Requirement: Workspace and attachment text SHALL support bounded continuation

Eligible workspace and attachment text reads MUST support scoped, cancellable UTF-8 pages of at most 16 KiB. A continuation MUST require the prior content digest. Regular unpaged behavior and source limits remain supported.

#### Scenario: A file is revised between pages
- **WHEN** a page is requested with the previous content digest after the source changes
- **THEN** the operation reports the mismatch and the client can start at the first page again.
