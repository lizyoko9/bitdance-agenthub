## 1. Native Bash and Archive Storage

- [x] 1.1 Save separate raw stdout and stderr with bounded booking and capture. Finalize the archive receipt without changing preview or command outcome. Enforce expiration and cleanup.
- [x] 1.2 Add a scoped, cancellable literal search and UTF-8 byte-range read. Wire opt-in normal Custom Bash tool exposure and document the resulting interface.

## 2. Verification

- [x] 2.1 Test stream provenance, late diagnostics, scope, bounded reads, interrupted and quota states, expiration, cancellation and normal dispatch compatibility without a provider.
- [x] 2.2 Run and record the offline paired long-log task with measured model-facing request sizes and gold evidence checks.
- [x] 2.3 Attempted each approved arm once. Retained the off-arm connection failure and on-arm provider HTTP 429 alongside the offline evidence.

## 3. Archive Retention and Coverage

- [x] 3.1 Discard temporary archives when a normally finished command fits in the inline preview. Previously those results consumed the same retention slots as truncated logs.
- [x] 3.2 Reserve 512 KiB for stderr within the existing 8 MiB limit. Previously stdout could exhaust the entire limit before diagnostics arrived.
- [x] 3.3 Verify both fixes without a provider and record sanitized fixture-denial reasons for future paired runs.

## 4. Instance Storage Budget and Maintenance

- [x] 4.1 Reclaim expired archives across idle conversations at startup and hourly, preserving safe file ownership and expiry checks.
- [x] 4.2 Enforce a 1 GiB per-data-directory raw output budget, with atomic booking and an unavailable receipt when capacity remains exhausted.
- [x] 4.3 Verify startup, expiry, and mixed-conversation quota handling offline.
