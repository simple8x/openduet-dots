# WR22 — room-bound supervised public document record

Extends WR21's existing explicit owner request and distinct planner outline.
A distinct room writer may submit a literal public release-note draft bound to
that outline; the distinct room reviewer may record ACCEPT, REJECT or HOLD
bound to the current draft event and exact UTF-8 SHA-256. No model/tool
execution is provided by these events. Provider callers are not authenticated
as models by this mechanism; the result is REVIEW_CLAIMED, not independently
verified factual accuracy. Authority is always NONE.

The existing authenticated room event endpoint accepts only the narrowly
typed public draft and review records. The bounded text is stored in the
durable event log; browser rendering is literal text, never a markup or
command interpreter. A writer may record UNKNOWN, RATE_LIMITED or REFUSED
instead of a draft. The record is terminal for that room request; an exact
duplicate is historical acknowledgment, not new work. STOP still prohibits
new events. No arbitrary prompt, paths, provider details, credentials, plan
execution, effect starts, task assignment or automatic model requests are
added, and these events cannot serve as cause for fixture-patch assignments.

The input facts and reviewer assessments remain assertions of the room
participants. A model-generated result must still be tested with legitimately
authorized, zero-spend providers, independent source/fact review and exact
task-origin evidence. The tests use synthetic principals and text, not a model;
the browser test demonstrates the native room transcript with its three roles.
Production HOLD. The reviewed public draft itself is not a code writer,
release approval or deployment authorization.
