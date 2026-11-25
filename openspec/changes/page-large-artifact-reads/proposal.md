## Why

One large `read_artifact` call currently injects an entire saved document, web payload, deck, or image artifact into the model. T02 protects the latest tool exchange, so dropping earlier exchanges cannot solve an oversized result in that exchange.

## What Changes

- Add exact UTF-8 page reads to the existing `read_artifact` tool.
- Let the Custom runner opt into an automatic first page for large artifacts. Continue to serve the existing full result for legacy requests and small artifacts.
- Bind each later page to the same conversation, artifact ID and content SHA-256. Use the existing artifact as the durable source.

## Capabilities

### New Capabilities

### Modified Capabilities

- `tools` gains scoped artifact pages, immutable continuation checks, and an opt-in first-page policy.

## Impact

The existing `read_artifact` tool, Custom tool context and offline evaluation. No new dependency, external API, database column or artifact copy.
