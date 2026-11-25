## ADDED Requirements

### Requirement: Stable facts SHALL derive from user-confirmed revisions

The application MUST support user-managed, versioned facts with conversation and optional Agent scope, expiry, source and retirement. Eligible Custom Runs receive bounded active revisions as context data. The history tool MUST limit retrieval to text excerpts in the current conversation.

#### Scenario: A user corrects or retires a fact
- **WHEN** the user changes a fact using its current revision
- **THEN** subsequent eligible Runs see only the current active value, or no value once retired.
