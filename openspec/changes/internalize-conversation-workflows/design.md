## Conversation experience

The user sends tasks and gives corrections in the same chat. Routine controls stay in the header. A file check appears in the task conversation only when the Runner has actual check results or a reason it could not check the requested files.

## Memory

Use the accepted user message as evidence. A bounded deterministic parser handles direct, unambiguous standing instructions and corrections, such as “以后周报交付路径用 reports/weekly.md” and “以后周报交付路径改为 deliverables/weekly.md”. The Harness assigns a fact key, records the source message and exact excerpt, and writes an immutable revision before dispatch. Corrections advance the same fact. Explicit withdrawal retires it. One-off instructions, quoted material, other agents' text and uncertain matches remain ordinary history.

Use an internal writer restricted to completed user messages in the same conversation. Store automated provenance separately from the existing manually confirmed revision source. Use a transaction and a source identity uniqueness guard to prevent duplicate writes on retry. If the source of the current automatic revision is removed, stop injecting that revision and require fresh evidence for a new active value. Clearing history invalidates all automated facts for that conversation. Preserve the existing 4 KiB context budget and the ordinary Custom Run scope. This path adds no model request and grants no tool permissions.

## Delivery

Accept only an unambiguous file deliverable explicitly named in the current user request for a supported ordinary Custom Run. Fix the target files before running the producer. Check complete, authorized file snapshots after tooling settles. The initial built-in checks cover presence and declared supported syntax, such as valid JSON. Bind receipts to the Run, user source and file digest. Describe the checks performed in chat. File checks and formal business-rule acceptance are distinct outcomes.

Keep eligibility checks for existing formal plans and retain their qualified rules and stored receipts. Use an existing formal revision automatically only when the exact task and binding were already established and can be unambiguously matched. Check fresh files for each run. For a request with no unambiguous target, keep the ordinary chat behavior. Retire the composer rule choice once the automatic completion path is verified. Existing bound callers can keep supplying a revision ID.

## Skill reuse

Publishing a candidate remains an explicit workflow because a published Skill changes later runs. A successful built-in file check alone is insufficient evidence for a Skill candidate.

## Verification

Run deterministic fixtures for memory correction, duplicate intake, deletion, conversation scope, temporary requests, JSON shape of receipts, missing files, ordinary chat and mismatched formal revisions. Browser coverage exercises clean chat chrome and inline delivery results. Real-model comparisons belong to T08.
