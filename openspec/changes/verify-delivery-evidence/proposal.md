## Why

A regular file delivery can display a passing check for an old but syntactically valid file. The Runner currently checks two post-run reads for stability and does not capture a pre-run baseline or check explicit content requirements from the task.

## What Changes

- Capture bounded before-and-after evidence for explicitly requested file production, including updates.
- Track a confirmed run write independently of observed filesystem changes.
- Check supported content assertions that can be traced to the actual user message and report unchecked requirements.
- Keep a compact result in chat for normal tasks, with additional details for failed or unverified checks.

## Capabilities

### New Capabilities

### Modified Capabilities

- `delivery-validation` gains stronger evidence for ordinary single-Custom file deliveries.

## Impact

Runner admission and completion, trusted file-write evidence, and the inline file check receipt. The existing workspace snapshot limits and model-request budget apply.
