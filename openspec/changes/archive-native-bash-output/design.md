## Context

Native Bash collects a shared 10,000 UTF-16 code-unit preview from two independently decoded pipes. The runner already sends and persists the native tool result. `read_artifact` can page saved artifacts, but stdout and stderr discarded by Bash cannot be recovered by paging that preview.

## Goals / Non-Goals

- Capture bounded raw stdout and stderr files before preview truncation, provide an honest receipt, and support search followed by a small targeted read.
- Keep archive retention and read scope explicit. Keep the existing Bash result, approval, stream provenance, and termination behavior.
- Validate transport and retrieval offline, then compare the decisions of a real model on the same task if the bounded trial is authorized.
- Scope the change to agent-dispatched native Bash in normal Custom Runs. Container-isolated and SDK-owned shell tools, general history summarization, and new UI are outside this change.

## Decisions

### Capture before truncation

Use a trusted server opt-in `AGENTHUB_CUSTOM_BASH_OUTPUT_ARCHIVE=on`, off by default. Only a normal Custom Run with `bash` gets the companion `read_bash_output` tool automatically. The archive writer receives the raw pipe chunks and stops writing at 8 MiB shared per invocation. It continues draining the process and collecting the same inline preview. Archive files never receive formatted tool annotations. The receipt `outputArchive` reports `status` (`complete`, `partial`, or `unavailable`), `archiveId` and `expiresAt` when readable, for each pipe its archived byte count, SHA-256 and completeness, and reasons for incomplete capture when applicable. Publish only after the files have closed and their metadata has been committed. Booking, write, close or metadata failures cannot change the command's observed exit code, `isError` or failure classification. Timeout, interruption, orphaned stdio cleanup, and quota can leave partial evidence. A normally observed nonzero exit can have complete evidence. Commands denied before execution publish no archive.

### Reserve archive space for diagnostic output

Reserve 512 KiB of the shared 8 MiB capacity for stderr. Stdout may consume at most 7.5 MiB, and stderr may use any remaining capacity. Each pipe remains an exact prefix of its observed bytes, with explicit partial coverage whenever bytes are omitted. A normally ended command whose output fits in the inline preview discards its temporary capture and publishes no archive receipt, including for an observed nonzero exit. Observed interruption can still publish a partial archive. Active captures occupy slots until they settle.

### Use private files and narrow read scope

Store bytes in a server-owned area below `AGENTHUB_DATA_DIR`, separate from the bound project and public files. Use opaque generated IDs and fixed names for stdout, stderr and metadata, scoped to the trusted current conversation. Never resolve a model-supplied path. Validate IDs, guard against symlink or non-regular archive entries, and never follow caller-selected paths. Keep at most 16 active or retained archive reservations per conversation, 8 MiB of output bytes each, and make references expire after 24 hours. Conversation deletion reclaims the directory as best effort. Disabling the feature stops capture and tool exposure. A log written to disk can contain sensitive data so enablement is a server operator choice.

### Clean expired archives and bound shared storage

Scan the private archive root on Node server startup and hourly thereafter, including while capture is disabled. Reuse the same expiration and safe deletion rules for closed archives and interrupted reservations. Also reclaim expired entries for the current conversation at booking and across conversations when approaching the shared limit. Maintenance failures leave unsafe entries alone and allow the application to continue.

Limit the combined stdout and stderr budget per data directory to 1 GiB. Charge each valid finalized archive its stored bytes and each unfinished reservation the full 8 MiB until it closes. Serialize the admission check and directory reservation with the existing SQLite write transaction, without schema changes. The lock ends before capture. Active and unexpired archives remain booked; when capacity is unavailable, Bash still runs and a result that needs an archive reports `archive_storage_quota_exhausted`. The budget covers raw archive bytes and reservations, independent of filesystem metadata and other application storage.

### Separate search and read from command execution

Use `read_bash_output` with `archiveId`, `stream` (`stdout` or `stderr`) and `action` (`search` or `read`). Search uses a case-sensitive UTF-8 literal `query` capped at 256 bytes, optional `offsetBytes`, and `limit` up to 20. Results return match byte offsets and a continuation, not matching line bodies. Search advances in bounded file reads and finds matches across buffer boundaries. Read uses optional `offsetBytes` and `maxBytes` from 4 to 4,096, returning one UTF-8 display segment, its actual offsets and extent, and the archive provenance. Do not split a valid code point at a response boundary. Files retain original bytes, with malformed UTF-8 rendered as replacement characters. Receipts state whether the selected archived pipe is complete. Missing, expired and cross-conversation IDs are unavailable; aborted reads cannot return content.

### Exercise analysis on a known-answer fixture

Run the existing Bash command path with a read-only synthetic emitter. Put distinct evidence about one fixture task at widely separated positions in the raw output, including stderr after the inline limit. Values are absent from the task prompt and sourced only from command output. Prove the old capture discards the decisive marker, and use real search/range reads through the Custom adapter in the enabled branch. Record source byte counts and measured or labeled estimated token counts, command status, correct evidence and final fields, plus each actual serialized request size. For optional real-model trials, use one run per arm on GPT-6 Luna with reasoning off and a fixed task, synthetic data, zero retries and no separate judge. Each arm permits at most eight model iterations and eight actual requests, ten tool calls, 64 KiB per HTTP request and 384 KiB accumulated, 1,024 output tokens per reply, and 90 seconds wall time. Restrict launches to the fixed fixture command, once per arm. Reuse the existing OpenAI configuration in a dedicated process. Hold the key in adapter memory and exclude it from any fixture child environment and temporary database. Record provider rate or credit failures as such. Meter the raw source with a named model tokenizer if available and distinguish validated model token counts from harness estimates.

## Risks / Trade-offs

- Synchronous capture can couple the child to disk latency. Bound each write by the observed chunk and the independent archive quota, and avoid accumulating the raw log in memory.
- Expired references are rejected immediately. Physical cleanup runs on the next sweep or relevant booking and can be delayed while the server is stopped or files cannot be removed.
- The extra lookup calls can increase latency. The evaluation reports both result correctness and transport cost. Two paired real runs show a controlled example without establishing a general pass rate.
