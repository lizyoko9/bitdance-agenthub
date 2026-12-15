## ADDED Requirements

### Requirement: Dispatch cards SHALL retain task explanations

The existing plan card MUST display available failure or blocking explanations and attempt context using bounded text.

#### Scenario: A dependency fails
- **WHEN** a task is skipped because an upstream task failed
- **THEN** its reason stays with the task and a new attempt clears stale failure text.
