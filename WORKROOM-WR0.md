# WR0 — Native Workroom event bus (lab / offline staging)

Status: **lab only, production HOLD, authority NONE.** Off unless `OPENDUET_WORKROOM=lab` and `OPENDUET_ENV=development`.
Unset: no route, no file, no `/api/state` key, no `/api/routes` key (legacy behaviour byte-for-byte as before).

## What it is
- One room = one append-only, hash-chained event log in `data/workroom/workroom.db`. Each committed record is the
  authoritative room transition; its deterministic reaction intent is stored in the same SQLite transaction.
  Publication is after successful COMMIT, never before.
- Typed events only: `room.created`, `task.assigned`, `artifact.ready`, `review.dispatched`, `review.verdict`,
  `task.outcome`, `room.stopped`. Payloads are data (exact keys); no grant, command, path outside the checkout, or secret.
- Identities: the owner session (PIN cookie) creates/stops rooms; each participant gets a per-room token
  (`Authorization: Workroom wrt_<room>_<hex>`) bound server-side to one principal and one role. Agents never get the PIN
  and cannot call any other API.
- Stream: `GET /api/workroom/rooms/:room/stream` (SSE, `Last-Event-ID` replay, then live from the same committed log).
  Producer receipt (seq + hash) is separate from consumer `POST .../ack` (per subscriber, monotonic, persisted).
- Controller (server) reactions are room records with deterministic ids: review dispatch after an artifact, outcome
  (`VERIFIED` / `FIX_REQUIRED` / `HOLD`) after an independent verdict. No self-review. STOP fences every later event.
- Notes (`POST .../notes`) are ephemeral progress/chat: not stored, not ACKed, never authority.
- Fixture runner: `scripts/workroom-agent.js` (deterministic writer/reviewer, local git only, no model, no provider).

## Storage (R6): one preprovisioned local SQLite database
- Runtime: built-in `node:sqlite` (Node >= 22.5; lab runtime pinned to Node 22.24.0, SQLite 3.54.1 as recorded from
  the loaded connection: `sqlite_version()` + `sqlite_source_id()`). On Node 18/20 lab mode refuses to start with
  `platform_hold` (no import, no crash, **no filesystem fallback**). The off path (OPENDUET_WORKROOM unset) is unchanged.
- Provisioning is an explicit one-time step: `node scripts/workroom-provision.js <OPENDUET_DATA_DIR>` creates
  `<data>/workroom/workroom.db` (schema `openduet.workroom.sqlite.v4`; v1/v2/v3 candidate DBs are refused). The server never creates it implicitly
  (`not_provisioned`), never migrates, never deletes; a pre-R6 filesystem layout or another schema -> `incompatible_state`.
- Settings, verified after open (fail closed if different): `journal_mode=DELETE`, `synchronous=EXTRA`,
  `foreign_keys=ON`, `busy_timeout` and `max_page_count` from the operator caps. Local filesystem only (NFS/SMB/9p...
  refused). No WAL (if WAL is ever chosen, the engine must include the WAL-reset fix, SQLite >= 3.51.3 or a backport).
- One store owner = one store INSTANCE (R6.1): a random owner token + monotonic epoch claimed atomically in the DB.
  A second instance is refused (`store_owned`) while the owner lives, in this process or another; every mutating
  transaction re-checks the token inside BEGIN IMMEDIATE (a stale writer is refused and latched: `owner_lost`);
  close() releases only its own row (CAS). Remote agents talk to the API only and never open the DB.
- Every write is ONE short `BEGIN IMMEDIATE` transaction: room row + first event; event (seq, prev, hash, exact bytes,
  producer, proposal digest, fence); its reaction intent (transactional outbox); a controller reaction completing that
  intent; STOP (an event, fence +1); ACK receipt; artifact bytes (committed before any event may reference them).
- Publication only after COMMIT returned: the caller's success, the in-memory fold, the subscriber wake (in-process,
  post-commit hint; subscribers register then drain the committed log; no polling, no file watch).
- COMMIT failure or uncertain response: store latched (`outcome_unknown`), nothing published, no retry; the next open
  reads the authoritative durable state. A row absent after an uncertain COMMIT never authorises re-running an external
  effect: agents decide by their durable operation record (below).
- ACK: one receipt row per event; cursor = contiguous receipt prefix; duplicate/stale ACK = `same` (read back from the DB).
- Agents (R6.1): on every connect the committed snapshot through its head is verified (seq continuity, prev chain from
  genesis, head hash) and replayed BEFORE any effect is considered; the stream resumes after that head. A STOP anywhere
  in the snapshot -> zero new effects. An effect may run only after the server COMMITS a fresh one-shot start
  (`POST /api/workroom/rooms/:room/starts {cause, nonce, fence}` -> 201; fixture-only, zero authority), checked
  atomically with STOP, the requested fence and the principal's current lease (R6.2). Any existing start, whatever the
  nonce, is read-only (`start_exists`) and never admits again; starts are never deleted; `artifact.ready` /
  `review.verdict` are refused (`no_start`) unless they match a start of their cause by their producer. Local order:
  admitting fsynced -> start request -> started (after a fresh 201, before the model step) -> computed (exact bytes) ->
  publish. Replay: committed -> skip; computed -> republish the same bytes; admitting or started -> UNKNOWN HOLD (never
  re-requested, never re-run); start_exists -> UNKNOWN HOLD. Nothing in local state is a reusable grant, so a lost
  response, a cloned or rolled-back state, or a second consumer never runs an effect twice.
- Lab isolation (R6.1, F4): SQLite calls are synchronous in the server's event loop (lock waits bounded by
  busy_timeout, fsync unbounded), so a slow Workroom commit also delays `/api/stop_all` (measured). A lab process
  therefore never hosts active effect control: legacy agent runs/approvals/resumes, scheduled and check-in work are
  refused (`workroom_lab_isolated`, worker `labGate` on start/answer/resume/effect/reconcile; check-in, schedule, CI
  watch; provider connection writes and model listing). Before anything else initialises, a lab process refuses any
  active effect-broker, AIOS or ICM configuration, and it refuses open/unresolved legacy runs or effects (R6.2).
  Chat/task creation, legacy STOP/resume, routes and idempotency are unchanged outside lab.
  In lab, global STOP durably increments the controller generation then seals every existing room with a STOP event.
  The Workroom generation marker commits last; startup catches an unfinished sweep (including STOP while disabled) before
  any outbox reaction or listener admission. Resume cannot reopen previous rooms; create a new room for new work.
  A failed fence keeps the controller paused, and a controller generation behind the DB fails boot. No remote agent
  cancellation is claimed: only the local durable admission/publication fence is CONFIRMED. A room-create body spanning
  STOP/resume is rejected by generation; no stale start or late artifact can pass a sealed room. Not proof of full server STOP responsiveness:
  that needs the Workroom store out of the event loop (a bounded IPC process, also for ICM), not built.
- Fault model: one local Linux filesystem whose fsync is honest; process crash/SIGKILL, COMMIT I/O errors (synthetic,
  at the adapter boundary). Not covered here: power loss, VFS-level fault injection, lying devices, network filesystems.
  Production stays HOLD until dedicated hardware with write barriers and VFS/crash qualification exist.

## Operator parameters (PROPOSED, no default in code; startup refuses lab mode without them)
`OPENDUET_WORKROOM_MAX_EVENT_BYTES`, `OPENDUET_WORKROOM_MAX_ARTIFACT_BYTES`, `OPENDUET_WORKROOM_MAX_STREAM_BUFFER_BYTES`,
`OPENDUET_WORKROOM_MAX_SUBSCRIBERS`, `OPENDUET_WORKROOM_MAX_DB_BYTES`, `OPENDUET_WORKROOM_BUSY_TIMEOUT_MS`. Values in tests are fixture values only
(busy timeout 1000 ms, DB 64 MiB, artifact 64 KiB, event 16 KiB, stream 256 KiB, 8 subscribers; none is a production default).

## Not in WR0
Production use, token re-issue/rotation, retention, room/artifact count caps, lease TTL by time, external adapters
(Slack/GitHub/A2A/hosted ChatGPT/Claude Duet SaaS), real AIOS/Timon/Orchestra integration (WR1), any rollback defense
without an external witness.
