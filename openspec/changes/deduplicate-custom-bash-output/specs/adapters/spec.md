## MODIFIED Requirements

### Requirement: Managed tool translation SHALL retain execution-error metadata

AgentHub tool consumers in CustomAgentAdapter and SDK MCP bridges MUST classify a result as an error when ok=false or successful-result isError=true. Successful-result values MUST remain intact for native surfaces and the model except for the narrowly defined Custom Bash projection below. Consumers MUST NOT infer command success from output text. Omitted metadata MUST preserve existing behavior. Command failure MUST NOT by itself abort the model's tool loop.

#### Scenario: Obtained command result carries an execution error
- **WHEN** an obtained tool value carries isError=true metadata
- **THEN** Custom tool.result and MCP results expose isError=true
- **AND** the original value remains visible to the model, allowing a later repair attempt.

#### Scenario: Existing tool omits metadata
- **WHEN** a successful tool returns only ok=true and value
- **THEN** existing non-error translation and content remain unchanged.

#### Scenario: Custom receives an unambiguous single stream
- **WHEN** Bash explicitly completed with no error, exit zero, no interruption or truncation and output exactly equals the only nonempty named stream
- **THEN** Custom MUST omit only output from the model tool message and preserve both named streams and all other fields
- **AND** native events, persistence, SDK bridges and scoring MUST retain the original value.

#### Scenario: Output cannot be safely omitted
- **WHEN** execution failed, fields are missing, output is empty, annotated or truncated, both streams contain text or the tool is not Bash
- **THEN** this projection MUST leave the result intact.
