## ADDED Requirements

### Requirement: Native Bash SHALL support bounded raw output archives

Normal Custom Runs equipped with native Bash SHALL support server opt-in capture of observed stdout and stderr in separate bounded archive files before inline truncation. Capture MUST preserve the original observed bytes and the existing inline and process result semantics. When a result includes an archive receipt, it MUST distinguish complete, partial, and unavailable archives, with per-pipe byte extent and completeness when readable. Capture MUST NOT manufacture bytes after output interruption or quota exhaustion.

#### Scenario: A failed command emits a decisive diagnostic beyond the inline preview
- **WHEN** opt-in Bash receives normal pipe EOF and a nonzero process exit after output exceeds the preview limit but fits the archive quota
- **THEN** the command keeps its failure status and bounded preview and returns a reference to complete captured pipe files
- **AND** the archived stderr includes the diagnostic omitted by the preview.

#### Scenario: A capture ends before either pipe has been completely archived
- **WHEN** an interruption, archive size limit, or storage failure prevents complete capture
- **THEN** the result states whether bounded partial bytes are available without changing observed process failure semantics
- **AND** an unavailable archive does not publish a usable reference.

#### Scenario: A command is denied or the policy is disabled
- **WHEN** a command is rejected before execution or Bash archive opt-in does not apply to the Run
- **THEN** normal tool behavior is preserved, without archive side effects.

#### Scenario: A normally ended command fits in the inline preview
- **WHEN** an opted-in Bash command ends without interruption and neither pipe's observed text had to be truncated
- **THEN** the result omits the archive receipt and any temporary capture is discarded, for zero and nonzero exit codes.

#### Scenario: Stdout arrives ahead of diagnostics
- **WHEN** stdout produces more bytes than it can retain while reserving 512 KiB for stderr within the shared 8 MiB archive limit
- **THEN** the archive reports a partial stdout prefix and preserves capacity for stderr
- **AND** archived bytes are exact prefixes and their combined extent does not exceed 8 MiB.

#### Scenario: Archives expire in an idle conversation
- **WHEN** the Node server starts or its hourly maintenance runs
- **THEN** it attempts to reclaim expired archives and stale reservations across the private archive root, including when capture is disabled
- **AND** it preserves unexpired entries and never follows symlinks.

#### Scenario: Concurrent captures share an instance budget
- **WHEN** a command would exceed 1 GiB of finalized raw output bytes and active archive reservations in the same data directory
- **THEN** the server first tries to reclaim expired entries before booking the full 8 MiB reservation
- **AND** if capacity remains insufficient, the command still executes and a result that needs an archive reports it as unavailable with reason `archive_storage_quota_exhausted`.

### Requirement: Custom agents SHALL be able to search and read archived Bash ranges

An opt-in normal Custom Run equipped with Bash SHALL receive `read_bash_output` for a named pipe. The tool MUST enforce conversation ownership, expiration, readable finalized archive state, and bounded, abortable operations. A caller can search literal UTF-8 text and receive offsets or read a bounded UTF-8 display range from a returned reference. Archive files MUST be addressed by opaque ID without exposing a host path. Capture and retention quotas MUST limit storage independently of the model context.

#### Scenario: Search and read a late diagnostic
- **WHEN** a caller searches an owned archived pipe for a literal marker and reads a range at the matched offset
- **THEN** search returns the byte offset even if the marker crosses an internal read boundary
- **AND** the range returns the original displayable text under the response limit and reports the captured byte extent and completeness.

#### Scenario: An archive is no longer available
- **WHEN** an ID is missing, belongs to another conversation, is expired, is unsafe to open, or the operation is cancelled
- **THEN** the request fails without exposing the host path or archive content.
