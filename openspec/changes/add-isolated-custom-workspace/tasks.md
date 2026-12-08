## 1. Isolated task entry and worker

- [x] 1.1 Add the explicit isolated single-Custom task request and trusted run binding. Check workspace identity, worker availability and the allowed tool set before launch.
- [x] 1.2 Implement bounded source snapshot and disposable Linux worker lifecycle. Verify local image, network, filesystem and process limits. Use a single staged workspace and verify process cleanup and snapshot sealing.
- [x] 1.3 Route the real Custom file and Bash tools through the run binding. Keep command result fidelity and block unexpected tool calls before executable dispatch.

## 2. Unified review and apply

- [x] 2.1 Create the frozen changeset and text diff from the checked snapshots. Persist its manifest and exact candidate bytes and expose unsupported changes explicitly.
- [x] 2.2 Connect the conversation to one changeset review. Reuse existing diff rendering and publish an unambiguous apply, reject or conflict state.
- [x] 2.3 Apply approved text additions and edits through the durable journal with conflict and restart handling. Build project artifact evidence after verified apply.
- [x] 2.4 Verify the production entry with an inert provider and real local worker. Cover shared files, unchanged source, isolation, resource and cleanup cases, denial, stale approval, repeated approval and recovery.

## 3. Bash-only comparison

- [x] 3.1 After parity passes, exercise an isolated Bash-only profile with scripted responses through the same review and apply path.
- [ ] 3.2 Run the bounded comparison after its real-model budget is selected and approved. Retain baseline and Bash-only task delivery, truncation, calls and timing. Report whether removing the structured tools pays off.
