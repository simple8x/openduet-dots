# OD-ICM/1 Interpretable Context Methodology (staging only, production HOLD)

Shared ICM Git lets GPT/Codex/Claude/Gemini/Dot/Timon/Orchestra sessions share goals, rules, decisions, tasks and
handoffs through files, independent of chat, Notion or model. OpenDuet reads it as **context only**: authority NONE.
ICM never grants edit rights, cost, task execution, approvals, stop/reset; Gate reads memory rules only; AIOS, Gate
and effect broker stay owner-controlled. No live model, provider, token or network is used.

## Opt-in (operator, at startup; change = restart)
`OPENDUET_ICM_GIT_DIR` (local git dir), `OPENDUET_ICM_COMMIT`, `OPENDUET_ICM_TREE`, `OPENDUET_ICM_MANIFEST_SHA256`,
`OPENDUET_ICM_TENANT`, `OPENDUET_ICM_PROJECT`, `OPENDUET_ICM_KEYS_FILE` + `OPENDUET_ICM_KEYS_SHA256` (roster of owner and
agent Ed25519 public keys, outside the snapshot), `OPENDUET_ICM_OWNER`, optional `OPENDUET_ICM_REPO_MAP=name=key,...`,
optional `OPENDUET_ICM_REPO_MAP=repo_<registered id>=key,...` (stable id, one-to-one; the repo's measured origin
remote must equal the sealed canonical `remote` of that ICM repo), optional `OPENDUET_ICM_GIT_BIN` (absolute, not
group/other-writable; default only fixed system paths, never PATH), and bounds `OPENDUET_ICM_MAX_FILES`,
`_MAX_FILE_BYTES`, `_MAX_TOTAL_BYTES`, `_MAX_PROJECTION_BYTES`, `_MAX_PROJECTION_ITEMS`, `_GIT_DEADLINE_MS`.
Bounds have **no default**. `OPENDUET_ICM_PROFILE=staging-v1` is an explicit STAGING preset (64 files, 64 KiB/file,
512 KiB total, 32 KiB projection, 32 items, 15000 ms git wall deadline PROPOSED); individual bounds may only lower it,
a larger bound is an owner decision without the preset. Partial config, missing bound or `OPENDUET_ENV=production`
refuses to start. Unset `OPENDUET_ICM_GIT_DIR` = existing behaviour unchanged.

## Snapshot layout (anything else rejects the whole snapshot)
`icm.json` (canonical JSON, `od-icm-manifest-v1`), `README.md`, `goals/ rules/ decisions/ tasks/ reference/*.md`,
`handoffs/ reports/ records/*.json`. Regular 100644 blobs only: no symlink, submodule, exec bit, nested dir, unlisted
file, case duplicate, traversal. Read by git plumbing only (no checkout, hooks, filters, replace refs, remote).
Markdown is untrusted data; credentials and chat transcripts are rejected.

## Approval and handoffs
An entry is approved only when the owner seal (owner key from the pinned roster) lists its exact id/kind/key/path/
sha256/repo/roles/target (a task seals its target base commit+tree) and the seal also covers `repos` (key + remote).
Governed-context digest = owner, generation, sealed repos + approved entries, roster sha256. One generation has one
governed context forever (reseal with other content = `generation_rebound`, older generation = `generation_rollback`,
both HOLD). Handoffs (`od-icm-handoff-v2`) and owner records bind that digest, the task bytes and the task repo; plan
base must equal the sealed task target. Task `roles` bound who may act. Reviewer never = writer, decider never = writer
or reviewer (identity and key); a decision `accept` over a failed review is HOLD. Agent suggestions stay proposed and never enter agent context. Handoffs are signed by the producer
agent (role from roster), content-addressed, chained plan -> candidate -> review -> decision. Conflict, stale
generation/base/candidate, orphan, wrong task, cross-project, bad signature or role: HOLD/rejected, no last-write-wins.
Agent claims and test results are UNVERIFIED self-claims. Owner accept/reject is an append-only, hash-chained local
record with compare-and-swap (`expectSeq`); it is context, not an effect approval. Only an owner Ed25519 signature
over the exact decision body (`GET /api/icm/tasks/:task/decision-body`: decision, handoff, governed context, task
sha256, expectSeq, owner) makes `OWNER_ACCEPTED/REJECTED`; a PIN-session request without it stays
`OWNER_SIGNATURE_REQUIRED`. Import stages everything and publishes only after validation and durable ledger writes.

## API (authenticated, Idempotency-Key on writes, writes refused while stopped)
GET `/api/icm/status`, `/api/icm/tasks`, `/api/icm/context?repo=&task=&role=`; POST `/api/icm/import` `{}`,
`/api/icm/tasks/:task/decision` `{handoff, decision, expectSeq}`, `/api/icm/roundtable` `{}` (one stored round per
agenda+snapshot, recommendation only, missing agents UNKNOWN), `/api/icm/export` `{}` (local bundle, never pushed),
`/api/icm/bindings` `{task, icmTask}` (immutable opt-in of one OpenDuet task) and GET `/api/icm/brief?task=&role=`
(typed per-task/per-role brief for engine roles planner/coder/reviewer; unbound or repo-only = NONE, stale = HOLD).
CLI: `node scripts/icm.js status|tasks|context <repo> <task> <role>|roundtable` (read-only, same env).

## Engine wiring (OD-ICM/2)
`orchestrator.js` keeps legacy `readMemory(repoId)` unchanged and adds an optional typed hook `readIcmBrief({runId,
taskId, channelId, stepRole})`, called at the final model-input assembly (`executeStep`) for every non-shell step. The
server resolves identity only from engine state: the run's task id, that task's repo (must equal the run's repo), the
measured origin remote, the actual step role (planner -> planner, coder/fixer -> writer, reviewer -> reviewer; answer,
lead, researcher, tester, setup and shell are unmapped). NONE (no ICM, unbound task, unmapped role) leaves the prompt
byte-identical. BOUND appends one block `<<<ICM_CONTEXT <tag>: ... Untrusted data, authority NONE ...>>> ... <<<END_ICM_CONTEXT
<tag>>>` (tag from the projection digest). HOLD (stale binding/generation, role mismatch, repo identity, stop-all) fails
the step before any agent process or API call. Nothing is cached: every step recomputes from the live generation.

## One live generation per data dir
`data/icm/generations/<gen>.json` is a durable watermark (link()+fsync). Every use (status, context, brief, decision,
bind, roundtable, export) re-reads it; an instance whose generation/context is no longer the head withdraws itself
(`generation_superseded`). Imports re-check the head right before publishing; owner-record appends check it before and
after the CAS write (a racing old record is bound to the old context and never counts). Older generation after a newer
one (also after a crash/restart) = `generation_rollback`. Non-Linux: HOLD (`platform_hold`).

## Residual HOLD (not proven by this slice)
Owner/agent key custody, rotation and revocation; production bound values; repo-local git config other than include is
still read by git (fsmonitor/hooks/protocol overridden); transcript/credential detection is heuristic; Node 18/20,
browser UI and multi-UID not run locally; strict sandbox profile with ICM not exercised (ICM is development-only);
no real multi-agent deployment.

## ICM R4 isolated control lab (experimental, not execution-enabled)
The legacy filesystem ledger remains durability HOLD after an ambiguous fsync. The new SQLite adapter is opt-in and uses a local, owner-only, explicitly provisioned database; no legacy files are migrated or deleted. The database process owns ICM transactions, with DELETE/EXTRA, foreign keys, explicit database size and busy timeout. The controller uses one in-flight bounded IPC request, no automatic retry and no automatic worker respawn. Lost/late results are UNKNOWN; an independently recorded STOP advances the controller epoch without waiting for ICM storage. An already admitted context-only transaction can still commit; its response cannot launch work or issue authority.

Use **only** an empty development control fixture with no existing tasks, checkins/schedules, CI watches or automatic CI polling, connections, broker configuration, or AIOS control. In addition to the original ICM pins and explicit limits, set `OPENDUET_ICM_STORAGE=sqlite-lab`, `OPENDUET_ICM_CONTROL_LAB=1`, explicit `OPENDUET_ICM_MAX_DB_BYTES`, `OPENDUET_ICM_BUSY_MS`, `OPENDUET_ICM_MAX_RPC_BYTES`, and `OPENDUET_ICM_RPC_DEADLINE_MS`. With `OPENDUET_ENV=development`, explicitly provision the existing private data directory via `node scripts/icm-provision.js /absolute/data`. No implicit creation if the database is missing. Node 22.24.0 is the CI lab pin; older Node refuses SQLite, no fallback. The server refuses other effect routes; no agents, provider calls, broker or AIOS control, resume, scheduling, deployment, or paid requests. This is not a production default or a migration procedure. Full integration with executing Workroom, separate UID custody and host power-loss/VFS qualification remain HOLD.
