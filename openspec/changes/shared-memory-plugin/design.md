# Use packaged JSON settings and a pure store resolver. Preserve the manifest ID and keep initialization with the context engine.

## Rollback plan
Restore the previous plugin directory, manifest and launcher reference together before restarting. Keep the previous database path and registration identifiers. No database migration is performed. Remove the optional roster section only after rollback.
