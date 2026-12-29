# OpenDuet / AIOS-Timon / Orchestra: one-shot reference lane

This review-branch change introduces a deliberately bounded, operator-only
**OpenDuet staging CLI**. It does not start a second scheduler and does not
register the names as generally available backends in the existing Web UI.
AIOS's established authority/receiver handles the Timon proposal; Orchestra's
actual Verifier handles independent execution. Neither service grants GitHub
publication, merge, release, deployment, or permission for arbitrary code.
Production stays HOLD.

## Pin and trust boundaries

- OpenDuet baseline `57a79996623832cdd41ff6020b5fe8a5264af752`.
- AIOS `6def63d134f00a1fa48fea44479701f6bad24942`, tree
  `9a9adf59450158bd00ff24d3f30bce56916a41f8`.
- Timon deployed strict free-only `0a185945df9a5fbd0956e4729d1c4bb1de8f26ac`, tree
  `2ac0faccf0738076a714295283b28286b58381a2`, loopback 33001,
  anonymous OpenCode DeepSeek free model. No substitute provider.
- Orchestra `777e41dd52edbf01456f7438d4d7dbb56ad7b375`, tree
  `a023a30dae01b58da8a3f187a2ce7216a11941e0`.

The adapter materializes Python source from pinned Git blobs, not mutable
candidate or component worktrees. The called interpreter and entrypoint are
operator supplied/trusted; the lane is not a sandbox for its own controller.
The staging root is newly provisioned private, non-root on Linux. Public test
fixture only, one `candidate.py` with known BEFORE and AFTER content identities.
The independent verifier uses actual kernel user/mount/network/pid namespace
isolation and a read-only snapshot. It never mounts the worker's Git metadata,
the original receiver DB, or the expected output. Trusted suite expected cases
are outside the candidate sandbox. It uses Orchestra's Verifier and evidence DB
directly, not its daemon/worker scheduler.

## Lifecycle

1. Validate the exact sources, available kernel sandbox, and (for launch)
   already provisioned strict-free Timon service + approved empty workspace.
2. Persist plan, then fsync an exclusive attempt marker **before** launch.
   AIOS itself creates the signed contract, permit, one-shot receiver claim,
   then invokes Timon once. On uncertainty, stop; no fallback or retry.
3. Read the settled signed receipt and oracle decision, anchored ledger head,
   independent receiver reservation and exact proposal bytes. Revalidate the
   AIOS signed terminal path on new private SQLite copies; the source state
   is read only. Do not accept a writer-produced summary as proof.
4. Construct a new clean, local, no-remote Git commit from the original input
   and actual one-file output. Run Orchestra's exact-commit independent
   trusted cases. Bind its persisted evidence to operation, artifact content
   identity, candidate commit/tree/base and exact suite/runner. Both case
   outcomes must pass, with no skip and source read-only/unchanged.
5. Persist VERIFIED_REFERENCE or HOLD. A subsequent invocation in the same
   root refuses. A new observe-only root may verify an explicitly identified
   historical operation; it never submits a model mission. No retry of an
   ambiguous previous launch. There is no cross-host atomic dispatch fence;
   a timeout can leave a remote mission in flight and requires read-only
   reconciliation of the existing attempt, not a fresh launch.

The CLI accepts exact modes (no arbitrary shell command, model, target or URL).
For historical settled evidence in a fresh private root:

```sh
node scripts/stack-stage.js --mode observe --root /private/new-stage \
  --python /path/to/staged-venv/bin/python \
  --aios-source /path/to/pinned-aios --orchestra-source /path/to/pinned-orchestra \
  --existing-root /path/to/settled-aios-stage --expected-operation <64-hex-operation>
```

For explicit new single-mission staging (only after approved retaining root
and strict free-only service preflight, no paid fallback):

```sh
node scripts/stack-stage.js --mode launch --root /private/new-stage \
  --python /path/to/staged-venv/bin/python \
  --aios-source /path/to/pinned-aios --orchestra-source /path/to/pinned-orchestra \
  --timon-repo /path/to/pinned-timon --timon-state /private/strict-daemon-state \
  --workspace /approved/retaining/root/new-empty-directory
```

The result reports new mission count (not billing requests or model inference
count) and observed cost. Never rerun launch on unknown/timeout/quota failure.
Operator approval for a new public synthetic mission is distinct from approving
arbitrary repo modifications. No production keys or private repository content
should be supplied.

## Remaining gates

Staging CLI only; integration with the normal OpenDuet Task/Gate/server,
arbitrary repository proposal transport and general reviewer contracts are
not yet enabled. Separate production controller/broker/key custody, STOP
revocation of distributed in-flight work, restart reconciliation of ambiguous
remote provider acceptance, host unit/rollback, and true external witness
qualifications remain necessary. The three systems share the same disposable
staging host operator, not independent production administration.

## Committed B13/B21 public-source writer handoff (observe only)

A separate OpenDuet command consumes the actual AIOS public-writer result,
not only the B3 arithmetic canary. It pins AIOS B21
`a46d6af9b1a936142f9f7a076d6a4b07139213bc` / tree
`7f59e8b7417d2770ee81a145f2b2a030b3903536`. Timon and Orchestra pins remain
the same. No launch mode, no model or workspace input, no credentials sent,
no GitHub write. The original AIOS ledger, witness and receiver are copied
read-only into one private evidence root; existing fixture keys are used only
in memory to derive the public registry. The B21 signed receipt and exact
original terminal decision are revalidated on those copies. The original
candidate SHA/tree/base and actual artifact bytes are checked, not a summary.

Orchestra then reruns the original owner-pinned suite on the exact candidate
in actual strict read-only isolation, using the pinned independent runner
and dependency inventory. OpenDuet binds receipt and new evidence to the
same operation, artifact, candidate, tree, base, suite, runner, original
review proof and case count, and records only reference PASS/HOLD.
A missing or conflicting receipt, a changed suite/runner, nonzero cost,
incomplete/failed oracle cases or wrong candidate is HOLD. No retries or
fallback, no second writer dispatch.

```sh
npm run stack:public-writer -- --root /private/fresh-stage \
  --python /private/verified-venv/bin/python \
  --aios-source /private/pinned-aios-b21 \
  --orchestra-source /private/pinned-orchestra \
  --existing-root /private/original-b13-run \
  --source-git-dir /private/original-source/.git \
  --candidate-git-dir /private/original-b13-run/candidate.git \
  --deps /private/original-oracle-dependencies \
  --expected-operation <exact-64-hex-operation>
```

This is a one-shot reference lane, not a normal OpenDuet server task engine,
provider-side acceptance fence, or independent production custody.

## B23: read-only historical AIOS reference in Tasks (development only)

The normal authenticated /api/state can display an optional operator-exported,
redacted JSON snapshot, with no task binding. Set both
`OPENDUET_AIOS_REFERENCE_FILE` (absolute path) and
`OPENDUET_AIOS_REFERENCE_SHA256` (SHA-256 of the entire file, obtained from a
trusted operator channel). Neither is accepted from HTTP, an agent, or state.json.
The server loads the file once at startup in explicit development mode only.
The file must be a bounded regular file and match the configured digest. Invalid
or unavailable input yields an unavailable card without paths or partial facts.
No private signing material, original databases, provider, or reviewer invocation
is used by the server or browser.

The operator format is:
```json
{"schema":"aios-reference-view-v1","capturedAt":"2026-12-28T00:00:00.000Z","effectStatus":null,"historicalRecord":null}
```
At least one of the last two values is required: an already authenticated,
anchored B6 effect-status result from the owner channel (not the surrounding IPC
reply), or the exact B22 `03-terminal.json` object from a trusted operator run.
If supplied together, they must bind the same mission, effect, operation and
receipt, with a terminal PASS. `capturedAt` is the operator's capture time; it
is not a freshness lease or an independent timestamp attestation.
The digest pins transport bytes, not their provenance: an owner must verify
the evidence before export; this display does not reverify authorization.
Use the same trusted custody assumptions as the original B22 replay.

The UI labels both sources historical and current status unavailable, including
when the historical result passed. It exposes only selected identifiers and
result fields. An unresolved effect never gets a PASS; a cancellation before
send is distinct from unconfirmed cancellation. A historical review is not
OpenDuet's own task evidence, task completion, authority to publish, or a STOP
acknowledgement. No task is created, updated, or linked; no live status retrieval,
control, install, or production rollout is implemented in this slice.

Verification: `node --test test/aios-status-view.test.js` (including the normal
authenticated state route), and the existing required browser smoke
`test/v52-browser.test.js` (independent reference card and normal Task flow).
