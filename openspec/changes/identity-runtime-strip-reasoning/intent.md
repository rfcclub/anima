# Intent: stored reasoning blocks are not sent back as context

## Problem
Conversation memories can contain the reasoning block of an earlier reply. The identity runtime passes them on, inside the compiled prompt and in recall results, so a later session receives earlier reasoning as context.

## Outcome
What a tenant receives from join, recall and direct recall contains no reasoning block. Stored memories, substrate files and substrate loading are unchanged.

## Out of scope
Cleaning the stored memories, and consumers of the compiler that do not go through the identity runtime.
