## Context

`fs_write` can pause before writing and records each applied file. Bash starts a host shell and records command evidence. The project artifact path depends on structured file-write evidence. A conversation setting currently controls only some of these paths.

In a no-model Colima probe, an unprivileged container saw only a synthetic staged copy, wrote to it, and left the source and the unshared marker untouched. A second probe verified a container-owned 100 MiB, 2,048-inode workspace with a read-only root and no host mount. The probes establish local runtime feasibility. Production cancellation, file relay, diff and apply will be tested through the normal task entry.

## Goals / Non-Goals

The first release supports a single Custom Agent on a selected local project and gives both tool interfaces the same workspace. The conversation exposes one isolated task action and one review for the resulting changeset. Group dispatch, native SDK tool execution, and combining this action with a saved delivery-validation binding are outside the first release. The Bash-only comparison follows verified workspace and review parity.

## Decisions

### One trusted task binding

The application creates and persists the run binding from the trusted task request, the selected workspace identity and the canonical source root. Agent text and tool arguments cannot choose the execution profile, source root, image, launcher arguments or review target. Bind the permitted tool set to the run before contacting the model. Deny unadvertised or unsupported tools before executable event publication and handler dispatch. Record a denial without executing a handler.

The first tool set includes `fs_read`, `fs_list`, `fs_write`, and `bash`. Every file tool and shell command targets the same run-owned workspace through a trusted broker. The host conversation file service remains the user's browser and editor interface. Isolated tool routing must avoid a fallback lookup of the live workspace by conversation ID.

### A bounded execution environment

Use a dedicated versioned Linux tool-worker image on an available supported local Docker engine. Provision and verify an immutable image before running an Agent. The normal run path uses the local image without a pull. One fresh container per run keeps the same workspace across tool calls. Its task account is unprivileged, with no extra capabilities, host sockets, injected provider secrets, host directories or network. The controller owns container lifecycle, command execution and cleanup. Use a read-only root filesystem and a separate bounded writable workspace. Start with a 100 MiB and 2,048-inode workspace and comparable independent bounds for any writable temporary storage. Bound host snapshot file count and bytes and set container CPU, memory, process and command limits. Admission fails explicitly when a required execution constraint is unavailable.

Copy current eligible regular files, including ordinary local edits, into the worker through the broker. Exclude Hub data, runner-private state, Git metadata, known local credential and environment files, and generated dependency trees using server defaults. Keep a bounded baseline with hashes and file identities. For aliases, unsupported types, or unstable reads, fail closed with a precise path. Stage the source bytes without a live bind mount. File read/list/write must use the worker context with bounded results, and Bash must execute inside the same boundary with the existing output and failure semantics. Retain real stdout, stderr, exit and timeouts. Record a signal only when the worker actually observes it.

After execution, quiesce the task process tree before capturing the final snapshot. The trusted controller must verify that new model processes cannot run while the snapshot is sealed. Snapshot contents are untrusted input and must be validated before import. At failure or cancellation, terminate the actual worker processes and reconcile container cleanup. A missing terminal or cleanup receipt cannot certify a review. No model-request replay or host-shell fallback is available.

### One review of exact staged changes

Diff the frozen final snapshot against the baseline. Build a persisted review manifest containing source binding, paths, change types and old/new byte hashes. Store approved-eligible bytes independently of the running container. Show all observed changes, including unsupported changes. V1 applies only regular UTF-8 file additions and edits. If a change includes deletion, rename, binary data, unsafe types or unsupported mode changes, show a non-applicable result for the whole change. An unchanged task needs no review. An unsuccessful task cannot produce an applicable review.

Apply and reject are authenticated user decisions for one exact changeset digest. Apply runs through a workspace-scoped server lock. It checks root and workspace identity, original file bytes and identities, and absence of new targets before the first mutation. Check again at mutation boundaries. Write only the approved frozen bytes using per-file atomic replacements and a durable apply journal. Record recovery on interruption or conflict after any write. Recovery may restore the original bytes only when the destination still matches the journal entry, so later user edits remain protected. A repeated apply cannot cause a second publication. Generate project artifacts from the successfully applied changeset evidence, while review always renders frozen bytes.

### A Bash-only comparison after parity

Set the tool list at the server for two otherwise identical isolated evaluations. A scripted no-model test verifies that the Bash-only run can read and edit, produce review evidence and apply through the same path. A separate bounded model comparison pairs eligible tasks, with the same model, workspace snapshots, budgets and validators. Collect successful deliveries, requests, truncation, and wall time. Keep default tool exposure during the experiment until results are reviewed. Official TraceTrial runs and their original settings are baseline observations.

## Risks / Trade-offs

- A local Docker worker adds setup and copy time. The host may lack the supported local engine or pinned image. The isolated action reports availability up front.
- A DOS within the container must be bounded by real per-container resource limits, including writable storage. A result byte cap covers only transfer.
- An in-process lock coordinates AgentHub writers. External editors are detected through the conflict checks. Multiple source writes use a durable journal and per-file operations, so an interruption can leave a recoverable partial state rather than a cross-file atomic commit.
- The file types and supported operations constrain the first version. The diff must expose changes that are rendered but cannot be applied. Review state and prepared snapshots need cleanup rules and restart recovery.
