## ADDED Requirements

### Requirement: Dispatch SHALL coordinate competing workspace writers

The Hub MUST give eligible concurrent writers separate offline copies and check the baseline before applying supported changes. Other writers MUST use mutually exclusive access on the same project. Existing permissions and approval boundaries SHALL remain in force.

#### Scenario: Parallel writers
- **WHEN** two tasks can modify the same target via Bash or another tool
- **THEN** the system isolates their work or serializes access and never silently falls back to host execution after an isolation error.

#### Scenario: Changed baseline
- **WHEN** a target changes after the isolated task starts
- **THEN** the conflicting application is refused and dependent tasks cannot treat it as accepted.

### Requirement: Child questions SHALL yield bounded execution capacity

A waiting child MUST yield its active execution slot during a user question and respect cancellation and the global limit when continuing.

#### Scenario: An answer arrives
- **WHEN** the worker can continue
- **THEN** it reacquires capacity before resuming work and releases it once when finished.
