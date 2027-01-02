# Supervised Alibaba public-document stage

One explicit public CI-summary text request, not a coding writer or production
deployment. The server and browser do not start it. The adapter reuses
~/.config/workroom/alibaba.key by default, and a separate role token; neither is
logged. Both legacy `sk-...` keys and dotted Model Studio `sk-ws-...`
workspace keys are accepted syntactically; dedicated `sk-sp-...` plan keys
require a different endpoint and are refused. Syntax is not authentication.
See [key formats](https://www.alibabacloud.com/help/en/model-studio/api-key-leak-investigation) and [endpoint errors](https://www.alibabacloud.com/help/en/model-studio/error-code).
Singapore HTTPS endpoint
`dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions`,
explicit model `qwen3.5-flash` or `qwen4-max`, one output, 512 completion tokens;
thinking, tools, search, streaming, redirects, retries and fallback are off.

**Live HOLD until independently authorized:** verify the exact model, key
workspace, region, quota and expiry, and provider-side stop-on-exhaust /
no-paid-overage controls. Local quota confirmation is an operator assertion,
not independent verification or a guarantee of zero cost. If the controls
cannot be verified, do not execute live. See
[Free quota](https://www.alibabacloud.com/help/en/model-studio/new-free-quota)
and [Chat API](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions).

Explicit one-stage command:
`node scripts/workroom-alibaba-public.js --config <private-config-file>`.
The owner-only 0600 config contains `port, room, role, cause, model, tokenFile,
quota` and optional `keyFile`. Token/key must be separate private files, never
command arguments. The quota assertion binds the exact model, room, role and
cause: `region: Singapore`, `maxRequests: 1`, `freeQuotaOnly: true`,
`noPaidOverageConfirmed: true`, `remainingTokens` >=10000, `checkedAt`
(epoch milliseconds within five minutes) and `expiresAt` (epoch milliseconds,
beyond the request deadline). Do not set these claims without actual controls
and evidence. No additional provider settings are changed by this code.

A fresh one-shot reservation and re-read of current room/head and global STOP
precede transport. STOP observed before the re-read prevents sending. A
concurrent STOP after the re-read remains a race; an already submitted provider
request cannot be recalled. STOP refuses publication and later roles. Any
ambiguous outcome retains the reservation; no restart/resend. The receipt's
attempt count is client-side, not provider-side exactly-once proof.

The receipt holds local input/output digests, optional audit Request ID and
completion ID, HTTP status, finish reason and provider-reported token counts.
Billing stays UNVERIFIED. Reconcile the built-in Audit Log by Request ID, then
check bill details after the reporting delay; avoid paid inference log delivery.
See [telemetry](https://www.alibabacloud.com/help/en/model-studio/model-telemetry#logging)
and [billing](https://www.alibabacloud.com/help/en/model-studio/bill-query-and-cost-management).
Loopback fixture tests do not invoke or qualify Alibaba live.
