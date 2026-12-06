## Why
A review job can be recorded or a replacement outbox row completed after a concurrent work or outbox change while the gateway lookup is pending.

## What changes
When an unchanged pending review and its work still match, atomically record its receipt and complete that same entry. If state, generation, target, event sequence, binding or row changed, leave current state untouched. Preserve existing idempotency binding, legacy deferral, and remote-read limitations.
