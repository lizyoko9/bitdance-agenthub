## ADDED Requirements

### Requirement: The Harness SHALL maintain evidence-backed facts from explicit standing instructions

For eligible ordinary conversation turns, the Harness MUST persist unambiguous standing facts and corrections sourced from completed user messages. The automatic write MUST be conversation-scoped, idempotent by source and fact key, and versioned separately from claims of manual confirmation. Injection MUST honor the active revision and existing byte and scope budgets. Retractions, source removal and history clearing MUST stop injection of affected automatic facts. Runtime detection MUST add no model requests.

#### Scenario: The user corrects a delivery convention in chat
- **WHEN** the user explicitly changes the same standing convention in a later message
- **THEN** the Harness creates a new revision and provides only the current value in the memory portion of subsequent eligible Runs.

#### Scenario: The user mentions a one-off file location
- **WHEN** a message describes a temporary task or leaves the fact ambiguous
- **THEN** the message remains available as history without creating a standing revision.
