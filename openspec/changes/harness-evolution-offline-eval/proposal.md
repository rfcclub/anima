# Proposal: versioned modular harness candidates and offline gated evaluation

Add a self-contained PoC for harness evolution (`rfcclub/anima#774`): an offline replay driver over the existing loop
contract, a versioned candidate manifest that pins module digest, baseline, model profile, change scope, budget and
fixture-suite version, an independent evaluator that compares baseline and candidate on development and held-out
fixtures, and an evidence bundle that never deploys.

The first candidate changes one concern — verification/recovery — with a pre-stop verification gate and a bounded
loop-breaker. No existing room identity, work authorization or lane code is modified.
