## Current failure

The ordinary file check binds the path before dispatch and reads it twice at completion. Both reads can agree on the unchanged bytes of an older delivery. A syntactically valid stale JSON file then receives a passing file check even when the producer made no tool calls and a value in the file violates an explicit user requirement.

## Bind the requested work

Build a bounded plan from a completed user message in an ordinary single-Custom conversation. Recognize direct creation, update or verification of a named file, including “请更新 `report.json`”. Freeze the paths, operation and supported assertions before calling the producer. The path and content assertions must be attributable to the exact message. Ambiguous commands and ordinary discussion keep their current meaning.

Capture a pre-run file baseline for production and update with the existing bounded, safe reader. Keep missing/readable/unavailable state, digest for readable bytes and the physical workspace identity. After completion, capture and cross-check the final snapshot. Treat an unavailable baseline or a changed workspace identity as unverified evidence. Refresh all observations for retries and discard provisional evidence when a run is cancelled or replaced. Keep the 8-file, 256 KiB per file and 1 MiB per capture bounds.

## Check the output and its source

Assess snapshot differences, exact run write evidence, format and requirements independently. A hash difference can show an observed change during the run window. A confirmed applied `fs_write` for the same path and final SHA-256 can also show that the Run wrote the bytes being checked. Collect bounded write metadata before evidence cleanup. A rejected write, shell exit status or assistant completion text does not establish an exact file write. With shared-workspace Bash, present the observed change and leave attribution unverified when there is no exact write evidence.

- A valid pre-existing file left unchanged without write evidence does not satisfy a create or update request. Keep “unchanged” distinct from a failed format check.
- A same-byte confirmed rewrite records both the write and the unchanged content. If the task explicitly requires new content, the rewrite cannot satisfy that requirement. If explicitly checkable content requirements are already satisfied, the result can state that it matches them without claiming new content.
- A request to verify an existing file evaluates its snapshot and supported requirements without requiring a write.

## Check the requested content

Support simple, literal assertions stated by the user, such as a required JSON field, JSON type or scalar value, or a Markdown heading. Example request: “请更新 report.json，week 必须等于 `2026-W48`，rows 必须是数组。” Reuse the existing deterministic workspace evaluator and bounded JSON parsing where possible. No model-generated rule or executable code runs on this path. Record exact requirement text, expected and observed values, location and check status with bounded display content. An unhandled or mixed content clause remains visible as unverified coverage; a successfully parsed clause cannot certify the rest of a sentence. Existing qualified formal plans remain a distinct path.

## Show the result in the existing conversation

Extend the inline file-check message with before/after evidence and named checks. The top-level result reflects observed failures and incomplete verification. Format success alone is described as a format check. Old receipts retain their original snapshot information and read as format checks; additive keys need no schema migration. Keep provider completion separate from delivery quality. An ordinary failure returns an actionable reason and preserves the user's output. The approved workflow remains free of model calls for validation and automatic reruns.

## Offline cases

Use the normal Runner with a scripted provider and temporary workspaces. Cover unchanged stale JSON, changed JSON with the wrong week, successful field and heading assertions, same-byte writes, read-only verification, missing or unstable baseline, externally changed output without run attribution, unsupported requirements, and cancellation or replacement. Check legacy receipt rendering and current inline results. Refer real-model performance comparisons to T08.
