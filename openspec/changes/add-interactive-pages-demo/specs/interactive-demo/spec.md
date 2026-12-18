## ADDED Requirements

### Requirement: The browser walkthrough SHALL run as a self-contained static site

The demo MUST label simulated activity, require no sign-in or model key and use only static assets under the project path. It MUST keep the production client and its REST and SSE contracts separate.

#### Scenario: Opening a shared project URL
- **WHEN** a visitor opens or reloads the static demo
- **THEN** a selectable guided case is usable without an application server, remote model, files or database
- **AND** the visitor can find the full desktop client and source documentation.

### Requirement: Visitors SHALL control replay and inspect meaningful outputs

The demo MUST provide three interactive scenarios, explicit review decisions, observable progress, inspectable tool results and a reset action. Simulations MUST NOT execute arbitrary commands or accept credentials.

#### Scenario: Plan revision and approval
- **WHEN** a visitor chooses a revised coding plan and approves it
- **THEN** the selected change is reflected in the plan and working practice board
- **AND** the visitor can expand the execution history.

#### Scenario: Failing test and repair
- **WHEN** a visitor inspects the failure and reviews the proposed fix
- **THEN** rejection preserves the original simulated outcome and approval produces a retest and updated result.

#### Scenario: Sales analysis
- **WHEN** a visitor runs the reporting case
- **THEN** the resulting figures agree with the bundled data and a report is downloadable locally.

#### Scenario: Restart during playback
- **WHEN** the visitor restarts or switches cases
- **THEN** pending events from the prior attempt cannot change the new attempt.
