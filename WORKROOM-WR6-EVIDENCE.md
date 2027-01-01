# WR6 evidence scope and failure reporting
A real reporting defect: v1 has independent pass/skip counters but no failure count or test scope, so the viewer must not infer all checks passed. v2 requires explicit checkedFail and checkedScope; v1 remains supported and explicitly labels missing failure/scope as UNKNOWN.

Groq GPT-OSS 120B proposed both bounded code fragments (single Free request, no model tools). The operator independently reviewed them before applying, adding formatting and an array separator only. Regression tests check strict v1/v2 fields and invalid counts/scope. No provider routing, execution authority, or production behavior is changed.
