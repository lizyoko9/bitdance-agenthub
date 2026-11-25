## 1. Implementation

- [x] 1.1 Read an exact persisted artifact in its current conversation, preserve the full legacy response, and add bounded UTF-8 continuation with hash checking.
- [x] 1.2 Connect a trusted opt-in to the Custom tool path and use the first page for large reads.

## 2. Validation

- [x] 2.1 Cover original shape, ASCII/Unicode boundaries, exact reconstruction, offset validation, stale digest, version siblings, deletion, scope and cancellation.
- [x] 2.2 Run paired offline Custom reads and verify the model-visible and native tool response sizes and the matching continuation.
