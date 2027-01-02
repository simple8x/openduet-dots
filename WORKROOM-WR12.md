# WR12: reviewed public release-note handoff

This local operator tool converts retained Qwen/GLM release-note records and separately checked operator facts into a deterministic, non-authoritative Markdown draft for simple8x/openduet-dots. No model calls, task dispatch, command execution from model output, patch application, publication or deployment. Raw model prose is represented by hashes only. The operator must independently verify the target repository, exact commit, CI run, counters and provider receipt provenance before use.

Inputs: `writer.json`, `reviewer.json`, `operator.json` (canonical sorted compact ASCII JSON plus LF). The operator object has exactly `repo` and `facts`; facts mirror the typed evidence fields, including the staging-only scope. Run locally:
```
node core/workroom-reviewed-pair.mjs writer.json reviewer.json operator.json
```
The result is a JSON proposal with authority NONE, or HOLD_INVALID and exit 2. The model identity and review are caller assertions, not authenticated; never treat this as task completion or deployment approval. Native writer remains NOT_VERIFIED.

## Retain the proposal in Workroom

For an existing operator-controlled Workroom lab data directory, import the same
three original records in one command:

```
node scripts/workroom-reviewed-import.mjs writer.json reviewer.json operator.json /path/to/workroom/data
```

This validates the entire pair before atomically replacing one private
`workroom-reviewed-bundle.json` file. Successful output contains only status,
authority NONE and the draft SHA-256. Input validation failure leaves the previous
bundle intact. The owner-only evidence read also accepts legacy triples when
the bundle is absent; a malformed present bundle is HOLD rather than a fallback.
Reload the Workroom page to see the retained draft. This is an explicit offline
operator import for public release-note records, not a native writer or a task
completion, and not production approval.

For explicit display of the exact bounded writer note, append
`--retain-authored-text` to the import command. This creates the version 2
bundle with an additional caller-asserted, plain-text draft field; the canonical
facts artifact is unchanged. The text is shown separately and never interpreted
as HTML or an instruction, never automatically applied, and not proof of factual
accuracy or task completion. Without the option, the default version 1 retains
the existing hash-only behavior. An invalid review never exposes a draft body.

## Separate room document previews (staging only)

The global reviewed-document preview above remains unchanged. For separate
operator-retained public drafts, supply a v2 reviewed bundle and a compact,
sorted canonical JSON plus LF binding review with exactly
`binding`, `bundleSha256` and `verdict: "ACCEPT"`. The binding names
`room`, `roomFence`, `pin: {repo,base,tree}` (from the owner room list),
`document` (doc- plus 16 lowercase hex) and positive integer `revision`.
The bundle digest must match its exact bytes. The binding review is a caller
assertion, not an authenticated room reviewer or native task verdict.

```
node scripts/workroom-room-document-import.mjs bundle.json binding-review.json /path/to/workroom/data
```

A revision is retained once; an identical import is idempotent, and conflicting
content is refused. Read it as owner with
`GET /api/workroom/evidence?room=<room>&document=<document>&revision=<revision>`.
The reader checks the actual current room pin/fence and refuses unavailable
or stopped rooms and mismatched bindings; a requested room never falls back
to the global preview. The body remains literal text only; no task, dispatch,
native completion, source checkout proof or production authority is created.
