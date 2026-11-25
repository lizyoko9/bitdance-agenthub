## T03 Workspace and attachment text

Use the existing text source rather than storing a second copy. Add an optional `page` to native workspace file reads and text/PDF attachment reads, using the existing artifact byte-page shape. Cap pages at 16 KiB of UTF-8 text, split on character boundaries, and require the previous SHA-256 for a nonzero offset. Changed sources require a new first page. Retain existing file, upload, scope and cancellation checks. An optional trusted Custom setting returns page zero automatically for large text. Existing unpaged responses and isolated tasks keep their current behavior. Native Bash continues using its own archive.

## T05 Request projection receipts

Native tool execution supplies the result and error state. Custom emits that native event before constructing the next model tool message. The Runner persists the original as a message part, and SSE supplies that original to the UI. T02 changes the model projection after this boundary; its omission markers and T03 references are not replacements for native evidence. TraceTrial's canonical projection identifies its native tool source by call ID and source line. Use Run, message and call identity together when tying a retained or compacted input back to a tool observation.

In an ordinary Custom Run, an explicit server setting enables the Runner to persist projected request parameters after context trimming and before the SDK call. The adapter reports the prepared messages, tools, model, Run/turn, and tool exchange provenance through an internal callback. The conclusive record is limited to the prepared inputs; transport admission and observed usage still come from the existing request tracker. Use scoped SQLite records and a conversation/Run-checked, read-only endpoint. Record a content digest and UTF-8 size. Keep an exact request-parameter snapshot when it fits. Use a cap of 128 KiB per captured request, 2 MiB of captured bodies per Run, a 64 MiB shared body cap, and 24-hour retention. Keep bounded metadata for omitted bodies and handle storage failures without changing execution. Do not include HTTP headers or provider credentials from configuration.

## T06 User-confirmed stable memory

Provide a chat view and conversation-scoped REST reads and writes. A user can explicitly save, revise, retire and set the expiration of a named fact. Preserve immutable revisions and the optional same-conversation source message. Facts can optionally target one Agent in the conversation. Use expected revision for competing writes. Inject only current, nonexpired facts into qualifying ordinary Custom Runs as bounded user-context data, with a combined 4 KiB cap. Omit it from isolated and delegated runs. A read-only history tool returns at most ten bounded text snippets with message IDs from the current conversation, including on installations without FTS. Prompt data does not grant tool permissions.

## T07 Reviewed Skill candidates

Provide a conversation-scoped candidate view and endpoints to generate a local deterministic editable draft from a completed Run with a verified passing formal-delivery receipt. Bind the draft to source Run, receipt, delivery revision and digest. Deduplicate sources and persist revisions. Task-specific instructions are editable by the user; raw log and command text is not copied into drafts by default. Only explicit review publishes a regular local, non-global Skill through the existing library. Verify the accepted revision and receipt again in the publication transaction. Record which Skill belongs to each published revision and allow that version to be retired. New Skills are assigned only through the existing library controls.

## Verification boundary

Basic compilation and implementation correctness checks accompany the code. Replay comparisons, real model runs, browser acceptance and reported quality or performance improvements are tracked by T08.
