## ADDED Requirements

### Requirement: Pure plugin manifest validation
`parsePluginManifest` SHALL parse and validate plugin manifests with zero host imports or I/O, enforcing a 16 KiB byte cap before JSON parsing, strict allowed keys at every object level, strict plugin ID and tool name patterns, bounded lengths and counts, and capability tokens restricted to `workTreeRead`, `workTreeWrite`, and `tmpWrite`.

#### Scenario: Strict manifest schema and size enforcement
- **WHEN** `loadEnabledPlugins` inspects a manifest that exceeds 16 KiB, is a symlink, has invalid JSON, unknown keys, mismatched or invalid ID, invalid tool or parameter schema, or requests `network` or an unknown capability
- **THEN** the plugin is skipped with a static reason code and skip logs contain neither absolute paths nor raw manifest contents

### Requirement: Operator enabled startup plugin loader
`loadEnabledPlugins` SHALL accept caller-supplied `pluginsDir`, `enabled`, `grantedCapabilities`, `reservedTools`, and `log`, perform no execution in Slice 1a, enforce canonical directory and entrypoint containment, enforce capability grant subsets, and reject reserved or duplicate tool names while allowing startup to succeed.

#### Scenario: No op when empty and valid plugin loading without execution
- **WHEN** `loadEnabledPlugins` is called with an empty `enabled` list or with a valid enabled plugin whose entrypoint is a regular executable file inside its plugin directory
- **THEN** an empty list returns a no-op without touching disk, and a valid plugin loads with its validated manifest and canonical `resolvedPluginDir` and `resolvedEntrypoint` without executing the entrypoint

#### Scenario: Capability grant subset and entrypoint containment enforcement
- **WHEN** an enabled plugin requests a valid capability omitted from `grantedCapabilities`, escapes `pluginsDir` or its plugin directory via path traversal or symlink, or has a non-executable entrypoint
- **THEN** the plugin is skipped with a sanitized reason log containing no absolute paths while valid sibling plugins still load

#### Scenario: Reserved and duplicate tool collision rejection
- **WHEN** an enabled plugin declares a tool name reserved by built-in tools or already registered by an earlier loaded plugin
- **THEN** the colliding plugin is skipped with a collision reason while earlier valid plugins remain loaded
