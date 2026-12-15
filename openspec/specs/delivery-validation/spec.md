# Delivery validation

## Purpose

Defines ordinary file checks, automatic source-based diagnostics and explicitly qualified delivery rules.

## Requirements

### Requirement: Deliverable validation SHALL be explicitly requested

The system SHALL provide scoped conversation operations to select user requirements and workspace inputs, request a validation draft from an existing Custom Agent configuration, review and activate an immutable revision, and validate current delivery files using an explicitly selected eligible revision. A user MAY explicitly bind an eligible revision to a formal single-Agent delivery request. Ordinary file runs MAY automatically perform source-based advisory checks under the bounded source policy. Only explicitly qualified rules SHALL grant formal acceptance.

#### Scenario: The user submits files for validation
- **WHEN** the user selects a saved plan and explicitly validates the files
- **THEN** the system checks the named current snapshots and returns per-check and overall delivery outcomes
- **AND** no generation request is made for reuse.

#### Scenario: An Agent updates an intermediate draft
- **WHEN** an Agent writes an intermediate output file or completes a message outside eligible source-based delivery
- **THEN** the system does not trigger generation or mark the deliverable accepted.

### Requirement: A bounded child Agent SHALL propose rules from user requirements

The framework SHALL invoke at most one bounded Custom generation request per explicit draft action with selected user requirement excerpts, intended input binding descriptors and the supported evaluator grammar. It SHALL exclude deliverable contents, unrelated history, inherited Skills, attachments and tool privileges. The generator MUST NOT gain tool execution when a provider emits unexpected calls. Each draft SHALL record the generator's running provenance and server-verified references to same-conversation user requirements. Invalid, stale, cancelled or incomplete generation SHALL produce no eligible revision.

#### Scenario: A tool call is emitted by the generator
- **WHEN** a generation response attempts any tool call
- **THEN** the call is rejected before any corresponding executable event or side effect
- **AND** no active plan is created.

#### Scenario: A rule has an invented requirement reference
- **WHEN** a draft refers to a requirement outside the selected user messages and excerpts
- **THEN** the invalid draft cannot become an eligible revision.

### Requirement: Validation functions SHALL be bounded and qualified

A validation plan SHALL support file presence, JSON structure, Markdown heading checks and restricted pure functions over declared snapshots. The checked data representation SHALL use a typed operator allowlist with explicit input, size, recursion-depth and work bounds and SHALL provide no arbitrary code execution or privileged I/O. Generated checks SHALL be reviewable. The system SHALL validate rule structure and run qualification fixtures before allowing activation. A custom function used for hard acceptance SHALL have reviewed, independently specified pass/fail expectations and SHALL pass the recorded qualification cases.

#### Scenario: A shape error shares valid JSON syntax
- **WHEN** the candidate map contains an object in a slot declared as string or null
- **THEN** the qualified plan fails the check and identifies the file and exact value path.

#### Scenario: A proposed function accepts a negative fixture
- **WHEN** the evaluator produces pass on a fixture whose reviewed expected result is fail
- **THEN** the function is unqualified and the revision cannot be activated as a hard check.

#### Scenario: A function requires an unsupported operation
- **WHEN** a rule uses an unknown operator, undeclared input or a capability outside the evaluator
- **THEN** it cannot be executed as an acceptance check
- **AND** the system preserves the unsupported requirement as unverified.

### Requirement: Saved rule revisions SHALL remain bound to their source and scope

The local database SHALL retain immutable rule/function revisions with their exact requirement refs, workspace/scope binding, engine version, content hashes, provenance and qualification evidence. Eligibility requires explicit activation of the exact revision and current compatible bindings. The system MUST NOT silently substitute another revision or adopt a cross-conversation plan. Revocation, deleted/edited requirement refs, workspace rebinding or unsupported evaluator versions SHALL invalidate use. The user SHALL be able to list and use eligible revisions after restart.

#### Scenario: Existing requirements remain and delivery bytes change
- **WHEN** a user selects the same active revision after revising an output file
- **THEN** the system evaluates the new bytes with the saved rule definitions
- **AND** retains the prior snapshot receipt as history.

#### Scenario: An upstream source or workspace scope changes
- **WHEN** a plan's source message is removed or edited, the workspace is rebound, or another conversation tries to use it
- **THEN** the old definition does not execute against that binding
- **AND** the system reports the stale or foreign scope.

#### Scenario: Eligibility changes during validation
- **WHEN** a rule is revoked or its source or workspace binding changes while snapshots are read
- **THEN** the framework detects the change before committing a current receipt
- **AND** the ineligible run does not produce a current pass.

### Requirement: Receipts SHALL identify actual checked file snapshots

The framework SHALL read complete bounded snapshots only from declared and authorized workspace inputs. It MUST reject escapes, symlinks or unstable reads and MUST NOT run checks on truncated content as if complete. Receipts SHALL bind to the exact input hashes, evaluator version and plan hash, and hold pass, fail or unverified with source and error location. A pass MUST require a nonempty set of successful mandatory checks and verified coverage of every mandatory requirement. The product MUST distinguish historical passes from results for current modified files and from producer self-reports.

#### Scenario: A file changes after a passing receipt
- **WHEN** its current digest differs from the receipt
- **THEN** the receipt remains historical and the current file has no verified pass until checked again.

#### Scenario: Validation encounters an unavailable snapshot
- **WHEN** a required input is oversized, inaccessible or changes while being captured
- **THEN** dependent checks are unverified and the delivery is not marked passed.

#### Scenario: The generated plan omits a requirement
- **WHEN** a reviewed mandatory requirement has no executing hard check or the plan contains no hard checks
- **THEN** the system shows the missing coverage as unverified
- **AND** the delivery is not marked passed.

### Requirement: The Hub SHALL automatically validate a bound formal delivery

The Hub SHALL verify eligibility of an explicitly selected immutable revision before starting the supported producer run. A bound run that reaches normal completion SHALL invoke the existing deterministic validator once after tool writes have settled, before publishing acceptance. The Hub SHALL associate the result with the exact run and revision, and SHALL show a durable delivery verdict and check details in the conversation. Execution state and acceptance state MUST remain distinguishable. Only a fresh passing receipt from that run and revision can certify delivery. This path MUST NOT require a separate validation action or a new model call.

#### Scenario: The bound producer writes a valid deliverable
- **WHEN** a formally bound single-Agent producer completes and all required checks pass
- **THEN** the Hub records accepted delivery with a new receipt for the checked snapshot
- **AND** the conversation shows the acceptance result without opening the rule panel.

#### Scenario: The bound producer finishes with an invalid shape
- **WHEN** a producer completes but a required check fails
- **THEN** the Hub preserves the produced output and records delivery failed with a reason
- **AND** the conversation does not indicate accepted delivery even if execution completed successfully.

#### Scenario: A run is aborted or the binding becomes invalid
- **WHEN** execution is aborted or the revision cannot legally validate the submitted snapshot
- **THEN** the run does not acquire accepted delivery
- **AND** the conversation shows cancellation or unverified acceptance as appropriate after reconnect.

#### Scenario: The user reruns the same formal delivery
- **WHEN** the user regenerates the unchanged formal request
- **THEN** the Hub validates its newly produced snapshot using the same exact eligible revision
- **AND** never reuses a historical or manual pass or silently selects a different revision.

### Requirement: Ordinary Custom delivery SHALL track designated sources and report bounded advisory checks

The built-in ordinary single Custom file flow SHALL recognize a single explicitly designated workspace Markdown or text source from the current request or configured Agent instructions. The system MUST bind it to an initial safe snapshot and a complete matching read in this run. Only source excerpts, declared target bindings and the restricted evaluator grammar MAY be provided to a tool-free child of the same run. Generated checks MUST remain advisory and SHALL never change the original acceptance, write permissions or correction decisions.

#### Scenario: A designated source contains a business constraint
- **WHEN** the ordinary file task has finished writing and the authorized source was read completely, is stable and fits the input bounds
- **THEN** the Hub may use at most one child request, zero retries, 45 seconds and 4096 output tokens to propose bounded rules
- **AND** it evaluates those rules on the final target snapshots, with traceable source lines, digest, generator provenance, check outcomes and counts separate from the primary receipt.

#### Scenario: There is insufficient evidence
- **WHEN** the source is ambiguous, unread, too large, changed or unavailable, generation fails, a rule has no valid provenance or a source requirement is uncovered
- **THEN** affected evidence is unverified and cannot certify completion
- **AND** the ordinary file checks still run unless cancelled.

#### Scenario: An unrelated or restricted run executes
- **WHEN** source checks are disabled or the request lacks an explicit source, uses an evaluation adapter, a child, a formal revision, an isolated workspace or a group conversation
- **THEN** no automatic generation is requested and existing budgets and validation paths are preserved.

#### Scenario: A child is cancelled or emits a tool
- **WHEN** the parent aborts or the generator attempts a tool call
- **THEN** the child stops without executing tools or creating active rules and no stale advisory pass is published.

### Requirement: Advisory collection checks SHALL use bounded source evidence

The ordinary Custom advisory generator SHALL be able to return source facts, constraints and deliverable references in the same response as its checks. The Hub SHALL verify these against the designated source, bound aliases and final snapshots before using them. Extracted records SHALL remain transient. The checks SHALL NOT grant formal acceptance, authorize writes, add requests or change eligibility for existing formal rules.

#### Scenario: One response describes the source and checks
- **WHEN** a generator returns a cited record, constraint and target binding
- **THEN** the Hub validates the source line, excerpt, values and binding and interprets only supported checks
- **AND** existing rule-only advisory responses still work.

#### Scenario: Invalid or incomplete evidence
- **WHEN** evidence is fabricated, ambiguous, unused, or insufficient to establish completeness
- **THEN** the affected checks remain unverified and cannot certify coverage
- **AND** unrelated valid suggestions remain eligible for advisory execution within shared limits.

#### Scenario: Keyed records and cross-file results
- **WHEN** a supported constraint requires unique keys, a match to source records, or agreement across declared collections
- **THEN** the Hub checks typed keys and values irrespective of row order and reports definite mismatches with a location
- **AND** an explicitly scoped Markdown section may be checked against a JSON collection using unambiguous entries, excluding examples and unrelated prose.

#### Scenario: Advice cannot expand scope
- **WHEN** new and existing advisory rules appear together
- **THEN** they share the same draft, request and execution bounds and cannot access undeclared inputs
- **AND** the formal validation grammar and stored evidence contract stay unchanged.

### Requirement: Advisory intent binding SHALL require unique source evidence

Collection intents MAY omit mechanically derivable fields. The Hub MUST require unique grounded bindings before running the existing bounded evaluator and MUST NOT loosen formal validation.

#### Scenario: Old or short collection suggestion
- **WHEN** file roles, source constraint and record spans are uniquely supported
- **THEN** the Hub binds them without a second request and checks the existing snapshots.

#### Scenario: Conflicting evidence
- **WHEN** facts cannot be proven, a target is outside scope or multiple mappings fit
- **THEN** that check remains unverified without preventing other valid checks.
