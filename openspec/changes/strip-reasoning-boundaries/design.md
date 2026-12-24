# Design

Retain the existing ordered regular-expression passes. Recognize case-insensitive plain and bold role labels without making tags case-insensitive. Treat CRLF as one boundary and permit CRLF after tag whitespace. A matching closing tag on its own line can follow a memory-shaped list line, provided no new reasoning opener intervenes. The truncated-block pass still stops at the next memory entry, heading or speaker. Inline closing tags retain the existing conservative boundary rule.

Test the four exact issue repros, repeated openers, prose, JSON and tenant authorization with the existing Bun suite. This is a pure string transformation with no durable or mutable policy state.

Only opener recognition uses the expanded labels; cut-block boundaries retain the original capitalized roles.
