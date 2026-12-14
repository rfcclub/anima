# Design: Pin the host-created commit

The host-run coordinator already retains the hash returned by createHostCommit. Pass that hash to pushHostStaged and to the GitHub tool as an explicit expected commit. The tool validates the hash, resolves staged HEAD with replace objects and grafts disabled, and refuses if it differs. It pushes the immutable hash, not HEAD. If expectedHead is present, retain the raw single-parent inspection and the remote compare-and-swap lease. Without it, use the existing ordinary push.

The ordinary model-authored push does not provide a host commit pin and is unchanged. The host pin is a host-side argument; it does not broaden branch policy or give an author a way to select the host commit.

Tests use real temporary Git repositories with an injected competing writer and fake network transport. They exercise substitution before inspection and after inspection. Existing tests cover valid revisions, fast-forward checks and protected branches. The probes do not establish that a normal author can mutate the host-owned staging repository.
