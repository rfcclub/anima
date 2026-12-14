# Proposal: cap review load per reviewer and reviewers per pull request

Cap how many open pull requests one pool reviewer holds at a time, and how many pool reviewers work the same pull request head. Both caps are read from data the service already keeps (the work store's review assignments and Mesh's job claims), are off unless configured, and refuse a claim rather than dropping the job. Out-of-pool reviewers keep their behavior.
