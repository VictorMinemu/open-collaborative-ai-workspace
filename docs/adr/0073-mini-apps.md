# ADR-0073 · Mini apps with a fixed renderer and live member authority

## Status

Proposed. Acceptance requires the combined approval, tenant, browser, desktop and revocation evidence in phase 07.37.

## Date

2026-12-13

## Context

A person can ask an agent for an inspection planner, a narrow interactive reply or a contact form. A published page needs an immutable presentation and a current decision for every data operation. The author, publisher, approver and reader may all have different rights. A board remains owned by Chat. An ordinary HTML attachment may contain scripts, so a general file viewer cannot be given access to workspace data.

## Decision

### A1 · Declarative ABI

Accept UTF-8 source and a strict manifest through the member API or an eligible Agent Channel turn. Treat the source as outside content. A bounded child checks the lexical structure and parses the same input with the installed HTML parser. The parent checks a flat typed tree, field bindings, operation declarations and limits again. Literal text goes through text nodes. The fixed renderer has no authored JavaScript, arbitrary styles, expressions, external URLs, raw HTML insertion, credential access or model tools. Files keeps the independent script-capable, data-free HTML sandbox from ADR-0061. A file preview can never acquire an app port.

Store a server-generated private object key and immutable byte digest. The version commits the source, schema, bindings, checked view and ABI. Keep the original source available only through audited, inert attachment downloads to the person who submitted it and eligible assigned reviewers. A preview uses synthetic rows. A card carries a neutral reference. Open the current per-viewer description before loading a release. Changing a referenced version requires a new deliberate open.

### A2 · Finite work

The shared contract caps source at 262144 bytes, the manifest at 64 KiB, nodes at 1024, depth at 16, collections at 16 and fields at 32 per collection. The parser has a 96 MiB heap, 2 MiB output cap and five-second deadline. The inspection sample measured 1059 source bytes, 1166 manifest bytes, 41 nodes, 3381 compiled bytes and 3779 bytes in the synthetic snapshot. A local cold sample took 103 ms. A 262144-byte two-node control took 130 ms and produced 263738 compiled bytes. These observations establish fit on the development machine. They do not predict production latency.

A document is at most 32 KiB of canonical UTF-8. PostgreSQL serializes and enforces 1000 live rows and 8 MiB per app, with separate 8 MiB recovery and 32 MiB version budgets. At the row ceiling, 1,000 copies of the 91-byte visit fixture would take 91,000 bytes before storage overhead. Two transactions competing for the last row admitted one. Ten active drafts per member, 50 versions per app and 100 apps per organization bound retained work. Orphan stages wait at least 24 hours for cleanup. An immutable reference protects its bytes.

Snapshots fit in 2 MiB. Calls fit in 64 KiB. A result fits in 256 KiB with at most 50 rows. A mount permits 4 concurrent calls, 8 subscriptions and 60 starts per rolling minute. A Redis lease belongs to one call and expires with the maximum mount lifetime. The local four-holder control refused the fifth and admitted a new call only after release. A session may have ten active mounts and an app 200. Mutation receipts are actor-bound and content-free, expire within 24 hours and count toward a 10000-receipt ceiling.

### A3 · Deployment and browser boundary

Require a separate cookie-free HTTPS origin in `OCW_APP_VIEWER_ORIGIN`. The isolated loopback harness uses dedicated local hosts. Production refuses HTTP. The web server and the connected API must agree. A TLS proof uses a temporary private trust anchor, correct and incorrect hostnames and the production loader. The viewer serves only the fixed iframe document under `/api/v1/mini-apps/viewer/abi-1`. Refuse credentials, unexpected hosts, aliases and method changes. CSP confines the script and style to their exact hashes and names the trusted parents. The signed-in host separately nonces its own scripts. Electron limits the exception to the verified frame route and member correlation. Switching servers retires the old renderer and permission.

Set the outer sandbox to `allow-scripts` only. The opaque child creates one MessageChannel and transfers one port to the exact deployed parent origin selected by a closed fragment. The host checks the source window, opaque origin, ABI, correlation and port count, then waits for the first load and greeting. A timeout, second navigation, malformed transfer, lost access, closed page or lost connection retires the generation and discards pending replies. The random correlation cannot authorize anything. An authenticated host alone holds the session-bound handle and confirms each change outside the frame.

### Live decisions and data ownership

Use `/api/v1/mini-apps` under normal session and CSRF controls. Recheck the organization resolver, direct person, team or organization grant, current generation, collection rights, source access and projection for each read, change, subscription, replay and export. Shell access grants no collection rights. Personal rows belong to the current human. Edit-your-own rows allow another reader but preserve the author. No administrator reads a private record by virtue of a role. PostgreSQL enforces the tenant, author, active membership and source backstops. A release never installs a grant.

The private port supports only `ocw.db.get`, `ocw.db.query`, `ocw.db.create`, `ocw.db.update`, `ocw.db.delete`, `ocw.db.subscribe` and `ocw.db.unsubscribe`. A declared query may return a count. A CSV export requires a separate host action and explicit grant. Validate filter, projection, ordering and opaque five-minute cursors within the authorized set. Bind changes to the expected release, complete typed row, original author, expected version and one idempotency key. A stale authorized write yields a content-free conflict. Re-read after review. No automatic overwrite. A board uses Chat's own projection, mutation and history rules. An app cannot broaden them.

Use the existing realtime client and an opaque `map:` stream with a dedicated authorization and replay mapper. Carry invalidations without data. Recheck authority at the point of delivery. A gap, source change or uncertain recheck requires a fresh authorized open. Hidden values cannot affect an unrelated stream, total, filter or indicator. Retiring a mount cannot recall bytes already read.

### Reviews and agent actions

Publication, migration, recovery and public exposure require an explicit, independently eligible administrator and every applicable quorum obligation. Attach the review to one human `server_apply` request through the existing approval service. Use its stored hash, distinct-seat votes and final savepoint. Exclude the requester. A rejection closes the request. Bind the exact immutable versions, ABI, source and access fingerprints, transforms, impact, data and policy revisions, payload hash, expiry and review id. Recompute after lock waits. Reusable approval, a card decision or a tool grant cannot publish an app.

Take the existing turn, board and approval source locks before the app and sorted row locks. Declare the affected streams before applying, lock user streams in order and opaque mount streams last. Abort if the declared set changes. Commit quota, receipt, revision, audit, state and invalidations together. Keep object storage and network access outside held transactions. Recovery is a new approved release. Restore retained private values only when compatible with subsequent edits. Preserve deletions and withdrawn rights. Require explicit typed defaults where later rows need them. Refuse unsupported widening and unresolved loss.

Agents can request `ocw_app_draft`, `ocw_app_query` and `ocw_app_change` through the Agent Channel only. The API derives the current turn, human, bot and recipient set. Apply existing scoped tool policy, stop checks, one-use approval claim, shared budget and sticky taint. A result requires permission for every current recipient. The cell never holds a member mount or an object key. Keep ordinary questions on `ocw_ask`.

### Public modes

Keep `OCW_APP_PUBLIC_ENABLED=off` by default. Enabling it requires a second isolated origin, `OCW_APP_PUBLIC_ORIGIN`, that serves only `GET /p` and `POST /p/action`. The outer page removes the fragment before making requests and retains the random handle only in memory. Persist only the purpose-bound digest. Recheck deployment generation, exact approval, release, grants and expiry on every operation and at least every 15 seconds while open. Disablement, revocation and rotation invalidate old authority. Use one day by default and at most seven days.

A read-only link serves the exact reviewed snapshot of allowlisted shared app fields. A submit-only link can insert into one isolated intake collection with an expiring server-issued attempt. An identical retry returns only a neutral receipt. Changing the payload, losing the receipt or expiring the attempt never inserts again. Only explicitly authorized recipients can read intake through their live member mount. Apply installation, link and address limits before side effects. Keep raw addresses and handles outside logs, storage, analytics and audit.

## Consequences

The supported pages trade arbitrary web behavior for a small, testable set of controls. Operators need a separate viewer host and an additional host only if they enable public links. A network interruption discards the live pane and requires a fresh open. Version and recovery budgets can block further changes until an operator resolves capacity. Audit records identify the actor, resource, result and operation without source bytes, document values, credentials, hidden fields, link URLs or host paths.
