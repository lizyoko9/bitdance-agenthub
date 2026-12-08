## Why

Users should be able to send a task or correct an agreement in chat. Session administration should not be part of every interaction.

## What Changes

- Remove the chat toolbar's delivery validator, memory editor and Skill candidate manager.
- Let the Runner check explicitly requested files at completion and present the result next to the delivered work.
- Maintain conversation facts from clear, attributable user instructions and corrections. Keep version history as evidence.
- Keep Skill candidate publication as a separately authorized action.

## Capabilities

### New Capabilities

### Modified Capabilities

- `conversation-context`: Harness-maintained memory derived from explicit long-term user intent.
- `delivery-validation`: deterministic checks of explicit file deliverables in ordinary tasks.

## Impact

Chat UI, user-message processing, the Runner completion path, and local evidence storage. No new external dependency or model request.
