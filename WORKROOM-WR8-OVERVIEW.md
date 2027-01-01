# WR8: committed room overview (Troupe-inspired)

Inspired by Troupe v0.8.0 Crew Rooms summary, the existing owner-only room list now displays its committed event count, unresolved/total task count and explicit STOP/HOLD state. A room's note text and task titles are never copied into the list. Unresolved is not a claim of running, and STOP does not imply completed or remotely cancelled. Held/unreadable summaries display UNKNOWN; an unavailable room cannot be opened. Overlapping room summary requests cannot overwrite a newer response.

No new API or persistence format, agents, provider routing, task assignment behavior, permissions or authority. The current lab uses only its existing committed owner read model and event notification. Tests use two synthetic rooms and actual browser/SSE/HTTP, verify cross-room activity, note exclusion, STOP and reload. No live provider.
