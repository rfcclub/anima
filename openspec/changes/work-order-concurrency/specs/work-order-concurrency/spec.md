# work-order-concurrency

## Requirement: Several agents run orders at the same time
### Scenario: CC-1 up to N agents start in one tick
- WHEN four agents each have an order and concurrency is 3
- THEN three sessions start in the first tick and the fourth waits

### Scenario: CC-2 one agent never runs two orders at once
- WHEN one agent has two orders and concurrency is 4
- THEN only one of them runs

### Scenario: CC-3 a finished order frees its slot at once
- WHEN a running order finishes while another agent waits
- THEN the waiting agent starts without waiting for the next interval and never more than N run together

### Scenario: CC-4 default stays sequential
- WHEN no concurrency is given
- THEN one session runs at a time

### Scenario: CC-5 invalid value and stop
- WHEN concurrency is 0
- THEN it is treated as 1, and stop() waits for every running order

### Scenario: CC-6 a throwing session
- WHEN a session throws
- THEN its slot is freed and the other agents keep running

### Scenario: CC-7 production setting
- WHEN the environment names no valid ANIMA_WORK_ORDER_CONCURRENCY
- THEN production uses 4
