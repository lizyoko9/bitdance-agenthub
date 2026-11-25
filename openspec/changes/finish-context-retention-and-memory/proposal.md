## Why

Workspace and attachment reads still have incomplete long-text coverage. The runtime also needs bounded request provenance, user-confirmed context that survives Runs, and a reviewed path from verified run evidence to reusable Skills.

## What Changes

- Page workspace and extracted attachment text, using content digests and the existing conversation scope.
- Add opt-in local Custom request projection receipts owned by the Runner.
- Provide user-managed stable memory and scoped, bounded historical message retrieval.
- Prepare reviewed Skill candidates from passed formal delivery evidence without calling a model.
- Reserve comparative effectiveness and benchmark acceptance for T08.

## Capabilities

### New Capabilities

### Modified Capabilities

- `tools`: workspace and attachment text pagination.
- `adapters`: reproducible local request projection receipts.
- `conversation-context`: confirmed memory and narrow history retrieval.
- `agent-builder`: provenance-bound Skill candidate review and publication.

## Impact

Custom tool schemas, existing chat and Skills UI, additive SQLite initialization and conversation-scoped endpoints. The implementation uses current dependencies.
