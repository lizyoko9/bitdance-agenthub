## Why

Visitors should be able to explore AgentHub from the repository without installing tools or using model credits. Full access to files, credentials and commands belongs in the existing local Electron application.

## What Changes

- Add a static browser entry with three guided, explicitly simulated multi-agent sessions, selectable plan revisions, approvals, expandable execution history and usable results.
- Publish the static bundle separately from the local application. Link the English and Chinese READMEs to the demo, desktop distribution and documentation.
- Verify a macOS arm64 desktop build from the published client source. Keep production adapters, permissions, data and packaging independent.

## Capabilities

### New Capabilities

- `interactive-demo` defines the browser-only replay, interactions and handoff to the desktop client.

### Modified Capabilities

None.

## Impact

Adds a separate build using existing workspace React and Vite tooling. No backend, API, database, model, desktop runtime or dependency changes.
