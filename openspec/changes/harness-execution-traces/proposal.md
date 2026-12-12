# Proposal: structured execution traces and evidence-backed failure attribution

Add one versioned, bounded execution trace built from the instrumentation the work loop already records, plus a diagnostic classifier that attributes a failed run to a failure class with evidence references and a machine-readable repair hypothesis (`rfcclub/anima#773`). No production behavior changes: nothing is stored or emitted unless a caller asks for it.
