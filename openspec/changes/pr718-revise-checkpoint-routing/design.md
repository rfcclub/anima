## Architecture

The #682 checkpoint continuation predicate applies only to start-work without a pull request. Include the job type in the dirty-limit selection before invoking that predicate. Revise sessions keep their existing host-publish path and its lease, generation, cessation and branch checks.

## Test Strategy

Use an in-memory work store, a fake executor and a trusted synthetic dirty status. Inject the checkpoint dependency exactly as the production handler does. Verify deadline and iteration-limit revise cases, and rerun the existing start-work checkpoint test. These tests use fakes; they do not assert a live GitHub push.

## Data and Dependencies

No schema, dependency or configuration changes.
