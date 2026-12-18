## Context

The public Next.js app needs dynamic routes, SQLite and SSE. GitHub Pages only serves files. The desktop build uses a standalone Next.js server and an Electron-specific SQLite binding.

## Goals / Non-Goals

Provide an immediately usable browser walkthrough and a clear route to the full desktop client. No cloud execution, model calls, uploaded user files or use of private history.

## Decisions

- Use the existing workspace Vite toolchain for a separate static entry. Keep Next standalone, the Electron runtime and the API contract intact. Use relative assets so the preview works under the repository subpath.
- Reuse the chat renderer, folding logic and client event store. Feed them curated synthetic events, clearly labeled as scripted. No server SDK, credentials, application database or live SSE connection. Only static, reviewed fixtures and in-memory choices.
- Provide three Chinese scenarios. A coding workspace offers a selectable plan revision and a working practice list. A failing test leads to a reviewable diff and a reversible approval choice. Sales analysis exposes source rows, calculated summaries and a downloadable report. Revising the plan changes the playthrough. Switching or restarting cancels stale events.
- Publish only the static build to Pages. Document local commands and link to a versioned, independently verified Apple Silicon DMG with checksum when published. Full clients use the user's model and local workspace. Keep binaries out of Git history.

## Risks / Trade-offs

Scripted replay demonstrates interaction rather than model performance. Label it persistently. Avoid fake free-form model input. Check subpaths, network isolation, browser navigation, narrow layouts, repeatability and separation of releases. Document desktop signing and platform limitations. Never overwrite an existing release asset.
