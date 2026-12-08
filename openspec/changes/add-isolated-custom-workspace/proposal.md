## Why

A file write requested through `fs_write` and one made by Bash currently follow different review and evidence paths. A single task workspace and one review of its actual changes give both tools the same boundary and keep the user from configuring per-tool permissions.

## What Changes

- Add one isolated task action for a single Custom Agent with a bound local project. Give its file tools and Bash one disposable execution workspace.
- Capture a bounded snapshot of the selected project. Keep its original working tree, Hub data and runner-private ledgers outside the worker.
- Build one review from the final staged changes. Apply reviewed regular text additions and edits through the Hub, with conflict detection and durable recovery state.
- After workspace and review parity pass, compare the existing tool set with a Bash-only evaluation profile using the same tasks and runtime.

## Capabilities

### New Capabilities

### Modified Capabilities

- `tools` gains an isolated task workspace, run-scoped tool authorization and a changeset review flow.

## Impact

Affected areas include the single Custom task entry, file and Bash execution, project artifact evidence, conversation review, and persistence. The isolated action uses an available local Docker engine and a versioned local worker image on supported macOS or Linux hosts. Existing chat remains available independently. Implementation uses current application dependencies.
