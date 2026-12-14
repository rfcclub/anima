## Why
Migration skips matching active records even when their source is missing, so synchronization can reimport them.

## What changes
Backfill only missing source values from explicitly sourced duplicate neurons, report actual updates, and reconcile the fenced final snapshot before retirement. Preserve all existing non-NULL values.

## Impact
The migration report gains sourcesBackfilled. No schema change, live migration, or deployment is included.
