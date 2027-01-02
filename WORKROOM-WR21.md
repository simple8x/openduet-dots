# WR21 — supervised public release-summary planning (lab)

The existing role-bound event log can retain a public release-summary outline
from the distinct room planner. This is data only, not an execution grant.
It does not change the fixture-patch task contract or start a writer.

An explicit owner request uses the existing authenticated room API:
`POST /api/workroom/rooms/:room/public-plan`, with exactly `eventId` and
`facts` (numeric jobsPassed, jobsTotal, testPassed, testSkipped, testFailed).
The counts are caller assertions, not independently verified CI evidence.
The room pin identifies the public facts' declared base; it does not authenticate them.
The room admits one request; the existing token-bound planner may submit one
`public-plan.proposed` event causally bound to the request with kind
`public-release-summary`, an ordered permutation of scope, ci-jobs, test-counts,
and style concise/structured. Other kinds, extra keys, writer impersonation,
wrong cause and new proposals after STOP are refused. Duplicate exact events
are historical acknowledgments, not a new operation.

Owner room readback exposes the recorded request/outline with authority NONE.
No provider, tool, command, arbitrary prompt, task assignment, outbox reaction,
approval or production action is authorized by this plan. The event cannot
serve as the cause of a fixture task. Existing fixture task paths are unchanged.
The new event types require compatible stores; an older store refuses unknown events during replay.

The local tests use simulated principals in a disposable SQLite/HTTP lab.
Native model initiation, real provider identity, quota/cost, draft generation,
independent factual review and task outcome are NOT_VERIFIED; production HOLD.
A supervised live pilot must separately prove those gates, with no retry of an
unknown provider attempt.
