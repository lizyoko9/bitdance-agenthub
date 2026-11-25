## Context

The existing tool registry has several large result sources. `read_artifact` returns the full JSON artifact content without a body cap. `fs_list` returns all entries and `report_task_result` returns normalized report arrays. Bash, `fs_read`, `read_attachment` and Skill loading have their own limits and content semantics. Image bytes can also enter through the Custom multimodal input path. An artifact already has a scoped stable identifier and a durable source, so artifact reads are the first implementation.

## Goals / Non-Goals

**Goals**

- Bound the model-visible artifact chunk and let the model resume from an exact byte offset.
- Preserve version, scope, deletion, cancellation and mismatch behavior.
- Exercise the real Custom transport and prove whole-content reconstruction with a fake provider.

**Non-Goals**

- Changing Bash capture, other tool outputs, SDK tool schemas, artifact storage, or Run context policy.
- Claiming a process RAM ceiling. The first implementation still materializes the stored JSON to hash it.

## Decisions

### Keep the existing source and scope

Reuse artifact ID plus the current conversation to fetch the exact artifact row. Page the UTF-8 bytes of the existing stored JSON, which also represents documents, code and web artifacts. Include artifact ID/type/version and a content SHA-256 in each page. A new artifact version has a new ID. The prior ID can still resume its own page as long as its row exists with matching content. Deletion or a different conversation returns unavailable, and the regular artifact lifetime also defines the reference lifetime.

### Bound each page and pin any continuation

The optional `page` input takes `offsetBytes`, `maxBytes` and `expectedSha256`. Offset defaults to zero and max length to 16 KiB. Accept explicit raw chunk lengths from 4 through 16,384 bytes. A nonzero offset needs the digest from a previous page. Reject a mismatched digest, invalid length, offset beyond the end, or a start inside a UTF-8 code point. End at the last complete code point within the requested range. Return the actual start, total and next offset, plus the literal text fragment. Each fragment is a piece of the original JSON text. Concatenated pieces reconstruct the exact source bytes. The raw chunk limit excludes JSON envelope and escaping overhead.

### Use trusted opt-in for automatic first page

Enable automatic first pages only for the normal Custom tool dispatch via `AGENTHUB_CUSTOM_ARTIFACT_PAGING=on` and keep it off by default. If the saved JSON exceeds 16 KiB and the caller did not supply a page, return page zero. Small artifacts and requests without either opt-in use the existing full result. Expose the page fields to Custom in the existing tool schema. Keep the original tool result and isError envelope. Check cancellation before querying and once more before returning a chunk.

## Risks / Trade-offs

Page reads take extra tool and model turns when relevant data comes later. The model may need to request multiple pages. Use the offline evaluation to compare the actual bytes received by the next request and validate UTF-8 reconstruction. Keep remote budgets and quality evaluation separate.
