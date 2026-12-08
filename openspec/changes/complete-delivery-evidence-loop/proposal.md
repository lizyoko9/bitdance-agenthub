## Why

Ordinary Custom delivery checks now verify declared artifacts, but the isolated Runner skips those checks, formal binding only checks final contents, and a producer stops before learning about a known defect in a draft it wrote.

## What Changes

- Evaluate isolated candidate bytes with the existing file check before making a frozen review available. Keep recorded application of the approved manifest separate.
- Require same-run output evidence for explicit named create/update targets in formal deliveries, while preserving snapshot-only verification.
- Give an ordinary Custom producer one bounded opportunity to correct a verified draft with a deterministic content failure, then run the file check again.
- Measure the change with the same scripted provider and task inputs before and after.

## Impact

- Affected capability: delivery-validation
- Affected code: Runner, Custom tool loop, snapshot qualification and isolated changeset handling
- Existing message parts, validation receipt schema and apply approval are reused.
