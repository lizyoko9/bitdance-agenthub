## ADDED Requirements

### Requirement: Artifact reads SHALL support scoped resumable UTF-8 pages

`read_artifact` SHALL support an explicit page request and an opt-in automatic first page for the Custom adapter. Non-paged reads with opt-in disabled MUST preserve the existing representation. The source MUST be the exact persisted artifact in the caller's conversation.

#### Scenario: A large artifact is read by an opted-in Custom agent

- **WHEN** an opted-in Custom agent reads an artifact whose saved JSON exceeds 16 KiB
- **THEN** the tool returns a first page with no more than 16 KiB of raw UTF-8 source, id, type, version, digest, total bytes and next offset
- **AND** the full stored body is omitted from the tool response.

#### Scenario: The caller resumes a page

- **WHEN** the caller supplies a valid nonzero byte offset and the same artifact digest
- **THEN** the tool returns the requested bounded UTF-8 fragment, ending at a complete code point
- **AND** continuation yields exact original bytes without overlap, with a null next offset at the end.

#### Scenario: The continuation is stale or unavailable

- **WHEN** the artifact belongs to another conversation, has been deleted, has a different content digest, or the request is cancelled
- **THEN** the tool returns a failure without exposing page bytes.

#### Scenario: A legacy request reads a small artifact

- **WHEN** a request has no explicit page and either automatic paging is off or the artifact fits in the threshold
- **THEN** it receives the existing full body and metadata.
