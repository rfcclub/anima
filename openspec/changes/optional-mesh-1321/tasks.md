# Implementation Plan

### Task 1: Credential-free install (SC-1)
- [x] RED: assert both manifests use optional peers and no private Git resolution in the public lock.
- [x] GREEN: move the pinned dependency to optional peers and regenerate the lockfile; explicitly install the pin in Mesh-enabled CI.

### Task 2: Unavailable mesh (SC-2)
- [x] RED: exercise Mesh tool and identity startup boundaries without resolving the package.
- [x] GREEN: isolate runtime imports and type contracts, return an unavailable result when absent.

### Task 3: Enabled mesh (SC-3)
- [x] Run existing presence, inbox, CLI and identity-runtime tests with the pinned dependency present.
- [ ] Run real typecheck, build and isolated startup; add the credential-free clean CI job.
- [ ] Run Orca verify and gate-code and publish guard; open draft PR for review.
