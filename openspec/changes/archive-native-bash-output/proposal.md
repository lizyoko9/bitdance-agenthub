## Why

Native Bash preserves a bounded stdout and stderr preview. When a late diagnostic falls beyond that preview, the model has no reference it can use to recover the missing evidence from the original command. Artifact paging already established a model-visible range-read pattern.

## What Changes

- Add opt-in native Bash output archives that capture each observed pipe before preview truncation. Publish an opaque reference, per-pipe coverage, and an explicit outcome when archiving is partial or unavailable.
- When a normal Custom Run is equipped with Bash and archiving is enabled, expose one read-only tool for literal search and byte-range reading of archived output in its conversation.
- Exercise the original command, result receipt, search and targeted reads in a controlled task whose source exceeds the test window. Compare the existing preview-only path with the archive path.

## Capabilities

### New Capabilities

### Modified Capabilities

- `tools`: Native Bash archive receipt, scoped search and reading, bounded retention and explicit failure semantics.

## Impact

Native tool capture, the Custom tool set, server-owned file storage and conversation cleanup. Preview and exit status remain compatible, and the change uses the current registry, event and persistence paths. No database migration or runtime dependency.
