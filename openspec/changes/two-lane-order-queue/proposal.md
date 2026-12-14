# Proposal: Two-lane order queue, slice 1 (lane filter)

Source issue: `rfcclub/anima#935` (approved intent). Slice 1 gives the pull-based order queue a lane model: `work` (kinds `implement`, `resolve-review`) and `review` (kind `review`). `pullAndClaim`, `claim`, `list`, `stats`, the worker tick and the `anima work orders` CLI become lane-aware, and a pull without a lane is the work lane so a work worker can never receive a review order. Later slices of #935: scanner-created review orders wrapping the mesh review job, and the review-lane worker.
