## Why

T01 recorded a final 780,422-byte request after 16 large tool results in one Custom Run. The existing history budget runs at admission, so accumulated observations can grow well past that initial estimate.

## What Changes

- Add an opt-in in-Run context policy for Custom. Measure the next request and trim whole earlier tool exchanges when necessary.
- Keep the exact Run input, latest evidence, and a recent failure. Fail with a stable reason before transport when protected input exceeds the estimate.
- When a retained exchange is still too large, compact the inline text of individual successful native Bash results backed by complete, unexpired archives. Keep tool calls and their corresponding result slots.
- Keep request-byte limits and tool execution evidence intact. Measure the policy with the existing offline workload.

## Capabilities

### New Capabilities

### Modified Capabilities

- `adapters` gains an opt-in Custom request context policy and a distinct pre-transport failure.

## Impact

Custom adapter options, request assembly, terminal error handling, and offline evaluation. Uses the existing model registry and request tracker. No database schema, public API, or dependency changes.
