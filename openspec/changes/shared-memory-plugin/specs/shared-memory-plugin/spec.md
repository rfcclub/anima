## ADDED Requirements
### Requirement: Shared plugin
The plugin SHALL bind each tool to the calling session.
#### Scenario: Session routing
- WHEN the session contains a room key
- THEN that room takes precedence over the configured default
#### Scenario: Missing store
- WHEN the requested state is unavailable
- THEN the tool must reject the request
