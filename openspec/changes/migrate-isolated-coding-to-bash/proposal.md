## Why

Custom coding tasks already run in a disposable project copy. A model can read and edit that copy with a shell. The Hub can verify the sealed files, determine which paths changed and apply an approved diff independently of the interface used to edit them.

## What Changes

- Make Bash the workspace interface for eligible, explicitly isolated single Custom coding tasks.
- Keep legacy agent grants meaningful when admitting tasks. Keep the structured file-tool profile as an internal comparison control.
- Support bounded readback of truncated output and one scoped attempt to correct an invalid delivery.

## Capabilities

- `tools`: isolated tool exposure, grant checks, output readback and candidate correction.
- `agent-builder`: independent, optional project-copy edit permission for Custom agents.

## Impact

The change affects isolated task admission, the Custom tool loop, the local worker image and isolated delivery checks. Ordinary conversations, planning, SDK adapters and the official benchmark profiles keep their existing contracts.
