# v5.5.2 candidate (review only) — one durable evidence/effect boundary

This change is prepared against `dot/od55-evidence-fence`
7c572610175e667cf2d02632faa35a0a6646b196. It is not authorization for
production, merge, release, deploy or a real provider/GitHub call.

- One Linux kernel flock per private broker ledger, acquired before loading
  state and before IPC, held by the broker's open fd. PID file is diagnostic.
  A second process cannot open the same ledger even during simultaneous startup.
  Require trusted state/key/socket ancestors, and trusted child PATH, shell and
  flock executables. Existing util-linux deployment now checks flock explicitly.
- For remote and local Git effects, launch a trusted child with closed dispatch
  gate; journal PID + process start and fsync before sending the release token.
  Failed save, missing PID identity, revocation or expiry before release means
  never execute Git/gh. Recheck immediately at release. EOF before token cannot
  execute, including if the broker dies before pdeathsig is installed.
- Local CAS still compares the approved base OID. A released update-ref with
  missing/nonzero acknowledgement is UNKNOWN, then read-only reconciliation.
  Positive durable merge receipt, exact current ref/ancestor, or preserved
  reflog can confirm. Absence of reflog is not proof of no effect; no auto
  retry. Only new gate protocol without persisted child identity proves that
  the command was not released. Legacy uncertain rows remain locked.
- PR permits cannot push their own base; in-flight/unknown operations on the
  same target lock the union of their referenced base/head branches. Recheck
  exact remote base/head after push and before PR-create gate. If either moved,
  push is PARTIAL and no create is dispatched. Concurrent reconciliation is
  serialized per effect so it cannot replace another recovery store.
- Test and reviewer evidence now bind their independent immutable snapshots
  to the same config/dependency digest. Changed reviewer deps (including ABA
  restores in live worktree) mean UNKNOWN/no bound commit. Old evidence without
  actual reviewConfig/reviewReadOnly is blocked until test/review rerun.
  Positive test fixtures explicitly contain the fields; assertions are retained.
- Existing real multi-UID test checks that a competing broker cannot replace
  the live socket. In-process fixture probes exercise actual broker handler,
  durable journal and real local Git, not a claim of real IPC or UID isolation.

## Remaining mandatory gates

1. New exact-tree GitHub CI (Node 18/20/22, browser, real root/multi-UID/Linux
   socket/bwrap) and then production-mode staged VPS/systemd checks. No approval
   to push, merge or deploy inferred here.
2. PR creation is by branch name in GitHub/gh; the API does not accept a CAS
   condition on both remote base and head OIDs. The last preflight catches
   already-visible changes; external modification after that observation
   remains a residual until the remote branch protections/exclusive custody are
   independently verified. Never call that path atomically pinned.
3. A user/operator with broker/root authority can alter protected local
   configuration/ledger, reflogs or lock inode. Deployment must keep the state
   directory on a filesystem supporting Linux flock; don't replace the lock file.
   Same-UID dev mode is only for fixtures, not a security boundary.
4. No real provider, GitHub PR, systemd or VPS execution was used by this local
   patch. Limits/timeouts and old process group identity after broker death
   remain host-dependent concerns (the production unit uses KillMode=control-group).
