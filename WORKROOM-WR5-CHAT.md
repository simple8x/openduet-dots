# WR5 room chat surface
The Workroom panel shows committed workflow events as role-labelled chat bubbles, and incoming room notes as a separate live conversation. The owner can use the existing notes API to exchange a short note. Notes never become tasks, permissions, approvals, tool arguments or authoritative results. Notes are ephemeral and do not survive a reconnect. The task event log, STOP and evidence panel are unchanged.

Tests use two isolated rooms and actual browser/HTTP/SSE traffic, asserting correct speaker and role labels, unchanged committed event counts after notes, and no cross-room note leakage. This is UI and note transport only; no live model conversation or provider integration is claimed.
