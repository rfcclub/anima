# Proposal: Pin the host-created commit

Carry the host commit's immutable object ID through the host publisher into the GitHub tool. Inspect the staged HEAD against that ID and name the object ID directly as the push source. Preserve the separate expected-parent and remote-lease checks for revises.
