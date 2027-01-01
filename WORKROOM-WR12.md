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
