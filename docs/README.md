# ANIMA documentation map

## Current entry points

- [Repository README](../README.md): setup and operation at a glance.
- [Architecture](ARCHITECTURE.md): room runtime, memory and the optional work control plane.
- [Reference](REFERENCE.md): CLI commands, room configuration, providers,
  environment variables and remote access.
- [Room configuration](ROOM_CONFIG.md), [provider setup](PROVIDER_SETUP.md)
  and [CLI reference](CLI_REFERENCE.md): configuration and command references.
- [Server operations](SERVER_OPS.md), [memory and sessions](MEMORY.md) and
  [identity runtime operations](identity-runtime-operations.md): operations.
- [Work publishing fallback](work-loop-publish-fallback.md) and
  [work tool boundary](work/exec-tool-boundary.md): scoped work-loop contracts.

## Design notes and historical context

- [System design](SYSTEM_DESIGN.md): design context, including earlier diagrams;
  prefer Architecture and source for current module boundaries.
- [Substrate adapter design](design/substrate-adapter.md) and
  [mapping guide](design/MAPPING_GUIDE.md): design references, not guarantees of
  deployed behavior.
- [Session lifecycle notes](components/SESSION_LIFECYCLE.md) and
  [memory backend specs](details/MEMORY_BACKEND_SPECS.md): historical detail;
  confirm operational defaults against current guides and source.
