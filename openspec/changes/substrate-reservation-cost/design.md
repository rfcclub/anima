# Design: bound the cost of reserving substrate scopes

`reservationIndex` builds, once per assembly, a suffix minimum per reserved scope: position `i` holds the cheapest cost among blocks at `i` or later that belong to the scope and fit the budget on their own. The lookup for index `i` reads position `i + 1`. Ordering, the held-back sum and the keep or skip decision are unchanged, and the compiled projection path that already passes reserved scopes uses the same code.

Tests count property reads rather than measuring time, and compare the index with a direct scan over randomized inputs.

## Limitations
Memory grows with blocks times reserved scopes. Reading the candidate files is not bounded by this change.
