## ADDED Requirements

### Requirement: Owners SHALL control isolated project editing independently

A non-orchestrator Custom agent MAY receive or lose isolated project edit permission independently of its ordinary tools. Agent creation and update MUST accept an optional nullable boolean, persist explicit settings across restarts, and treat absent updates as preserving the setting. A null value SHALL inherit the legacy combination of Bash and file-write grants. An explicit isolated permission MUST NOT grant host tools.

#### Scenario: An owner chooses isolated-only coding
- **WHEN** an owner selects the isolated coding preset and saves
- **THEN** the agent can use Bash in the disposable project copy and its ordinary conversation only receives question and attachment tools.

#### Scenario: A legacy role is loaded after an upgrade
- **WHEN** the stored permission is null or an old client omits it
- **THEN** the existing role's effective project grants are preserved, including an existing read-only role.
