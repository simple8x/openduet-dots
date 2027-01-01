# WR12: reviewed public release-note handoff

This local operator tool converts retained Qwen/GLM release-note records and separately checked operator facts into a deterministic, non-authoritative Markdown draft for simple8x/openduet-dots. No model calls, task dispatch, command execution from model output, patch application, publication or deployment. Raw model prose is represented by hashes only. The operator must independently verify the target repository, exact commit, CI run, counters and provider receipt provenance before use.

Inputs: `writer.json`, `reviewer.json`, `operator.json` (canonical sorted compact ASCII JSON plus LF). The operator object has exactly `repo` and `facts`; facts mirror the typed evidence fields, including the staging-only scope. Run locally:
```
node core/workroom-reviewed-pair.mjs writer.json reviewer.json operator.json
```
The result is a JSON proposal with authority NONE, or HOLD_INVALID and exit 2. The model identity and review are caller assertions, not authenticated; never treat this as task completion or deployment approval. Native writer remains NOT_VERIFIED.
