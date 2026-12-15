## ADDED Requirements

### Requirement: Long equipped skills SHALL support scoped section retrieval

Custom and Codex load_skill MUST allow an optional section selector for a versioned index or a single section. Original requests MUST continue returning the full method.

#### Scenario: A selected method changes
- **WHEN** the client asks for a stale section or loses access to the skill
- **THEN** the tool refuses the request without reading arbitrary paths or granting extra permissions.
