## ADDED Requirements
### Requirement: Standalone installation
ANIMA SHALL install and start without private Mesh access.
#### Scenario: Credential-free install
- WHEN the checkout has no Mesh package or private repository credentials
- THEN installing, typechecking and starting ANIMA succeeds.
#### Scenario: Unavailable mesh
- WHEN Mesh is absent and a caller requests a Mesh tool or identity route
- THEN the result reports unavailability without crashing the runtime.
#### Scenario: Enabled mesh
- WHEN the pinned Mesh package is explicitly installed and enabled
- THEN existing Mesh behavior and tests remain compatible.
