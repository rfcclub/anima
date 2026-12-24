# Intent: ANIMA without Colony Mesh (#1321)

## Problem
The private Git dependency prevents an otherwise public ANIMA installation.

## Desired Outcome
ANIMA installs, typechecks and starts without Mesh. Enabled installations preserve their existing integration.

## Success Criteria
- A clean credential-free CI job installs, typechecks and starts ANIMA without Mesh.
- Mesh tools and routes report unavailability when Mesh is absent.
- Mesh-enabled installations retain their existing behavior and pass the existing tests.

## Intent Approval
Status: APPROVED
Source: https://github.com/rfcclub/anima/issues/1321
