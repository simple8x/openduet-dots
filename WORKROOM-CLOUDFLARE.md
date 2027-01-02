# WR Cloudflare outbound status relay (staging, authority NONE)

Scope: implement an opt-in, one-room remote MCP read path for an existing public
document room. This is not a new room store, agent scheduler, task writer,
production service, OAuth implementation, or proof that Duet's connector can
authenticate. Local Workroom stays the source of truth. The Worker has no
backend URL, process execution or event-write tool. It holds one ephemeral
challenge for at most 20s; no old status is cached or replayed. A disconnected,
revoked, unknown or unresponsive origin returns UNKNOWN. STOP is displayed,
not enforced by this relay. A fresh observation can race subsequent STOP or
revocation; it is not an authorization decision.

    MCP client --HTTPS + reader token--> Worker / Durable Object
    VPS connector --outbound HTTPS + connector token--> /connector/poll
    VPS connector --room read grant--> 127.0.0.1 native status GET
    VPS connector --outbound HTTPS + connector token--> /connector/reply

The two Cloudflare bearer credentials must be separate random 32-byte hex
values. Both are configured as secrets (never variables in the repository).
The native read grant stays on the VPS. Remote output contains the room ID,
revision, STOP/paused flags, public document status and grant expiry only.
It does not expose draft text, CI facts, role tokens, provider keys or the
native grant. Reader and connector are separately revocable; do not grant
owner/member tokens to this process. A trusted connector could lie about a
status; this is transport evidence, not independent attestation.

## Setup gate (owner-authorized staging only; not performed by CI)

1. Verify Workers **Free**, no Worker Paid, AI Gateway credits, Containers or
   paid service. Use a dedicated Worker and one fixed public-document room.
2. In cloudflare/wrangler.toml set WR_ROOM and WR_HOST to the exact room and
   assigned Worker hostname (name.account.workers.dev). Defaults intentionally
   refuse everything. The SQLite DO binding is compatible with Workers Free;
   the relay does not use durable storage. Configure the two secrets
   WR_READER_TOKEN and WR_CONNECTOR_TOKEN using Cloudflare secret management
   without printing them. Do not expose a public route without these controls.
3. After separate deploy approval, deploy only the staging worker. Check denied
   unauthenticated requests before connecting any VPS. Register HTTPS /mcp
   using the reader Bearer token on a client that supports it. No dynamic OAuth
   discovery; Duet compatibility must be verified before marking GO.
4. On the owner VPS, create a dedicated room read grant and save it in a
   regular owner-only 0600 file with one hardlink. Save the connector token
   separately in the same manner. Configure WORKROOM_MCP_ROOM,
   WORKROOM_MCP_PORT (local HTTP server), WORKROOM_MCP_GRANT_FILE (absolute),
   WR_CF_ORIGIN (exact https://name.account.workers.dev with no trailing slash),
   WR_CF_CONNECTOR_TOKEN_FILE (absolute). Run
   `node scripts/workroom-cloudflare-connector.js` once to check transport,
   then run with an explicitly bounded WR_CF_MAX_POLLS (default 1, max 8640)
   for a staging session. The connector uses no inbound VPS port and will
   stop on relay HTTP errors rather than retrying indefinitely. With one
   connector at five-second minimum intervals, 17,280 polls/day is an upper
   bound excluding result posts; actual account quotas must be monitored.
   Do not run multiple copies or auto-upgrade the plan.
5. Verify live discovery, a read of a real room, owner STOP reflected on a new
   read, read-grant revocation, offline timeout, unauthorized and cross-room
   denial. Confirm free quota and billing. No deploy/merge or model calls in CI.

## Tests

`node --test test/wr-cloudflare-relay.test.js` (Node 18+ protocol tests,
Node 22+ Linux actual local Workroom lab route). Includes a Worker/DO handler
test harness using standard Request/Response objects and a true local HTTP
fixture, plus native Workroom lab server on supported hosts. The handler
harness is not a Cloudflare emulator or hosted deployment. The exact
Cloudflare runtime, remote TLS, real Duet OAuth/Bearer behavior, and VPS
installation must be checked independently. No provider calls.

Official references:
- https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
