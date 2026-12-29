# Member keys, sign-ins, workspace tools and review

An operator decides whether external clients can reach this installation. An administrator limits the
clients, operations and resources in their organization. A member chooses which of those permissions to
grant. Each use still depends on current access to the underlying task, conversation, file or note.

External access starts with `OCW_MCP_EXTERNAL=off`. Keep it off unless you have a reviewed issuer,
registered clients and a deployment plan. Paired Work Zone sessions use their own authority. The only
automated saved sign-in integration in this release is a local test-only service. Other sites require a
person to take control.

See [ADR-0071](adr/0071-keys-mcp-and-quorum.md) for the ownership and revocation model.

## Give an agent limited use of a personal key

1. Open **Settings → Keychain** in your own signed-in account. Name the key, restrict its destinations
   and choose the agent. Enter the value only in the private form. Confirm using your current password.
   A confirmation lasts at most two minutes and applies once to that change and revision. If interactive
   verification is unavailable, the change cannot proceed.
2. When **Key use → Pending** shows a request, check the agent, helper if present, operation, destination,
   expiry and outside-content warning. Decline an unfamiliar request. A pending request makes no provider
   call. Assigning the key to an agent alone does not permit its use.
3. Select the narrowest duration the policy allows. **Once** covers the reviewed call. **This task**
   ends with the named live task or its deadline. **One hour** ends at the server's deadline.
   **Until revoked** still depends on the same unchanged authority. Outside content, an absent policy or
   a more restrictive applicable rule can leave only **Once**. A change of owner, key revision,
   destination, operation, helper, audience or policy can require a new decision.
4. Review any separate action request in **Approvals**. Granting key use leaves the action review in
   place. The agent receives a bounded status while it waits. A successful continuation runs as the
   original requester. The API uses the sealed value only inside the corresponding proxy.
5. Use **Allowed** to revoke an allowance and **History** to inspect its use. A revocation stops future
   calls. A call already accepted by another service may finish. If the outcome is **unknown**, compare
   the receipt with the service's own activity before starting another action. A repeated click must
   never cause a second effect.

The owner can decline or revoke with a current signed-in session. A personal item cannot acquire a
unit's authority. Existing unit manager checks, approved destinations, account restrictions and
mailbox purposes still apply. A trusted child turn retains its parent's person, conversation and task.
A helper name supplied by an agent cannot create such a relationship.

### Suspected secrets in chat

When a message is flagged, use **Edit message** or **Remove detected text**. **Open Keychain** opens
the private settings page without carrying the draft across. The warning keeps the unsent draft local.
The API checks submitted messages independently, including edits, retries and AI prompts. Detection
covers the supported patterns. Treat any credential sent elsewhere as exposed and rotate it with the
provider.

## Import selected logins

Use **Import from Bitwarden** on a trusted device. Use a single unencrypted personal Bitwarden JSON
export. The export can contain plaintext secrets. Keep it out of chat, file uploads and synchronized
folders. Follow your organization's handling policy for the source file when finished.

Review the eligible HTTPS origins and their entry numbers. Duplicate origins have separate numbers.
Select only the intended rows. No entry starts selected. Unsupported entry types, ambiguous origins,
missing required fields and embedded factors are skipped. This flow never imports attachments, scripts,
personal notes or shared access. Confirm the exact selection. Cancel to abandon the preview. A different
file, another session, an expired receipt or a repeated confirmation requires a new preview.

| Limit | Value |
| --- | --- |
| Input and total decoded text | 2 MiB each |
| Entries and selections | 500 entries, up to 100 explicit selections |
| Structure | Depth 24, 64 fields per object, 8 KiB per string |
| Output | 128 KiB preview, 1 MiB selected records |
| Worker | Five seconds per parse, two simultaneous parsers, 64 MiB heap and 160 MiB resident memory |
| Receipt | Five minutes, single use |
| Imported profiles | Personal, up to 30 days or a shorter browser policy |

An eligible row becomes a saved personal profile. Saving a profile does not enable a service, authorize a
bot or sign anyone in.

## Use a saved sign-in

Under **Settings → Keychain**, create a personal profile or a **new** shared profile with named
recipients. Choose one exact HTTPS origin, including any non-default port. No wildcard, path, query or
embedded identity is accepted. The earliest of your chosen deadline, the organization limit and 90 days
from creation applies. Use and rotation never extend the deadline. Protected edit fields start empty.

An owner may replace or remove the profile and change a shared audience. A named recipient may request
use only. They receive neither the owner's personal account nor the owner's mailbox, verification
factor or Work Zone browser state.

1. Open the sign-in request in your own authenticated takeover. Check the service and profile. Wait for
   **Securing the browser** to finish. No other tab, passive viewer or agent may control this operation.
2. For a supported service, choose **Continue with this sign-in** and confirm privately. A supported
   factor requires its own human decision. **Approve this email check** is a separate single-use decision
   for a matching recent event in the same member's authorized personal mailbox. It cannot use a unit
   mailbox. Protected deliveries remain excluded from automations, search, notices and attachments.
3. An unsupported challenge, changed origin, unverified delivery or unavailable service requires manual
   participation. Use **Take control manually** only when you recognize the site. No saved material is
   transferred to an unsupported destination. There is no general code retrieval or forwarding operation.
4. Use **Return control** to release the private operation. The broker starts a clean context using only
   the permitted member-bound state. The earliest profile, grant, policy, session and cookie expiry wins.
   **Stop**, cancellation, a lost takeover, a changed profile or an expired two-minute lease closes the
   protected operation. A person can renew the lease while authorized. Check the current card before
   starting over.

### Reviewed service registry

The default is `OCW_SIGNIN_SERVICES=disabled`. This release includes **no production handler for
automated third-party sign-in**. A member-provided URL cannot enable one. Production sites use manual
takeover. Never set a production process to test mode.

The integration fixture uses the release's `ocw-signin-fixture` descriptor, revision 1, client
`ocw-local-profile`, origin `https://signin.ocw.test`, and only `sign_in`, `factor` and `mail`. Run
the isolated checks below to enable this descriptor in a disposable test process. The runner sets
`OCW_SIGNIN_SERVICES=local-fixture` and provisions separate synthetic personal and shared identities.
Only the personal account can use the supported factor and local GreenMail verification. The test
service checks its own registration. No third-party service receives a submission.

To withdraw a descriptor, disable the selection, restart affected instances together and confirm that
new requests offer manual handling. Remove affected grants and verify pending holds and derived sessions
are retired. An update requires a reviewed server release with a new descriptor revision and a fresh
compatibility run. Re-establish the affected profiles and approvals. A configuration change alone cannot
add handlers or turn a test-only destination into a production service.

## Configure a quorum

In the tool approval editor, choose a specific operation and a group of named people, organization
roles or unit leads. Set the required number of distinct people. Up to ten groups and 100 total seats
are supported per rule. A reviewer matching two roles cannot fill two seats in the same rule. Each
applicable organization or unit rule must pass. The requester cannot fill a seat. A roster with too
few eligible people cannot authorize an action.

**At least** is inclusive. The reviewed `payment-usd-v1` descriptor applies only to the registered
`submit_payment` operation with its exact three-field schema, a recipient UUID, a nonnegative integer
`amountMinor` and currency `USD`. The UI takes two-decimal USD amounts. The server compares integer
cents against up to ten strictly increasing thresholds and uses the highest matching tier. Other
operations use unconditional groups. Missing amounts, a changed schema, unknown currency and incorrect
precision cannot silently select a lower tier.

Use the original card or **Approvals** to inspect progress. Each reviewer can cast one vote. A veto
ends the request. A signed-in requester may have a separate confirmation to give even after every seat
is filled. Both orders work, and both decisions bind to the same reviewed action. Expiration, a stop,
policy changes, a lost role or changed arguments can make a decision stale. Refresh before reviewing
again. A quorum cannot replace member consent, and an ordinary one-person rule continues to work.

## Use Tandem tools in Work Zone

The daemon offers the `ocw` server automatically on a supported active prompt. The recorded adapter
baselines are Claude Code 2.1.332 with Claude Agent SDK 0.3.282 and Codex app-server 0.172.0. The
installed MCP SDK is 1.30.1. The negotiated protocol is `2025-11-25`. A client requiring an
unsupported revision gets no usable registration. OpenCode has no workspace-tool adapter in this
release. Adapter checks use the installed SDK, scripted runtime messages and the bundled stdio
transport. No live provider account is part of these checks.

Open **Tandem tools** in the session to inspect availability. Update an old daemon and check for a
conflicting project registration if the tools are unavailable. The device uses its existing
authenticated link. Do not paste a bearer or add a listening port. A controller change or reconnect
requires a current grant. The prompt's human is the actor. Sponsored prompts retain the original
requester's restrictions. Results must remain readable by the session audience. Losing access to a
source also withdraws its associated session output and replay.

| Tool | Required scope | Supported result |
| --- | --- | --- |
| `whoami` | `identity:read` | Acting member ID and effective operations |
| `search` | `search:read` | Bounded readable messages, cards, memory or files |
| `read` | `chat:read` | An allowed conversation or thread page |
| `post` | `chat:post` | One attributed human message in an existing conversation |
| `ask_agent` | `agent:ask` | Accepted or pending reference for an eligible agent |
| `tasks` | `tasks:read` or `tasks:stop` | List, inspect or stop a task with live conversation and stop authority |
| `memory` | `memory:read` or `memory:propose` | Search, read a revision or propose a reviewed append or replacement |
| `files` | `files:read` | List, inspect or read bounded text from an authorized saved file, attachment or note |

Treat a pending result as unfinished. A page contains up to 20 results. Search queries and excerpts
are limited to 512 UTF-8 bytes each. The limits are 8 KiB per write and 16 KiB per content field.
The serialized tool payloads allow 32 KiB per request and 64 KiB per response. The device can have
up to four operations in progress per prompt. Each dispatch has a deadline of 15 seconds.

Use stable resource IDs and current revisions. A changed revision requires a fresh read. File
references return no local path or signed download URL. A missing grant never expands the catalog.
External clients use the same operations under their own narrower scope and resource selections.

A file received through **Shared with me** stays in the human viewer. Even an editor cannot select the
owner's Saved file as an MCP resource through that grant. Both external clients and Work Zone exclude
these shares from file listings, search and reads. A workspace search by the member can still return
the current share. Revoking it removes that result too.

## Enable an external MCP client

### Operator prerequisites

Use one HTTPS API resource. Serve the normal API and web app on trusted origins. The authorization
server must have a different hostname from both. Keep Caddy's exact discovery path and API route.
The API must see the canonical scheme and Host. Trust only the configured reverse proxy hops. Keep
ordinary issuer egress validation, public DNS restrictions and TLS verification enabled.

The reproducible local profile combines the following images. The digest in each row identifies the
reviewed image. The [test composition](../infra/keys-issuer/compose.yaml) binds only the private
runner's local ports. It uses synthetic identities, an internal certificate authority and a disposable
development realm. Use the issuer's production configuration and a secured database on a real deployment.

| Component | Pinned digest |
| --- | --- |
| Keycloak 26.8.2 | `sha256:b12c63c23040beff917078db3d32acfefae21383dc96362cd4b47dd7a9e3ec43` |
| HAProxy 3.4.9 Alpine 3.25 | `sha256:6e95fb84d945cac83ce618e2223dee6ce2fca126f87c20e5186cd131c773d642` |
| Caddy 2.11.7 Alpine | `sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f` |

**The issuer ingress is required.** Keycloak with resource indicators enabled accepted an exchange
where the client omitted the resource. The [pinned policy](../infra/keys-issuer/resource.cfg) requires
one explicit, exact resource indicator on every authorization-code token exchange. Keep the issuer
listener private. Expose only its reviewed HTTPS ingress and keep management separate. An alternate
route to the token endpoint invalidates the compatibility proof. The policy uses `KEYS_REALM` for
the realm name and `KEYS_RESOURCE` for the canonical resource URL. The issuer still validates the
authorization request, code, client, redirect, PKCE verifier and resource. The profile requires
form-encoded requests with a content length of 1 to 8,192 bytes.

Use the [Keycloak MCP guidance](https://www.keycloak.org/securing-apps/mcp-authz-server),
[container guidance](https://www.keycloak.org/server/containers),
[realm configuration guidance](https://www.keycloak.org/server/importExport),
[HAProxy configuration manual](https://docs.haproxy.org/3.4/configuration.html) and
[reviewed image recipe](https://github.com/docker-library/haproxy/blob/83d9010d84ce2a3e35f741449f7722ea83a7f4a3/3.4/alpine/Dockerfile)
when reviewing an upgrade. The [synthetic realm definition](../infra/keys-issuer/profile.mjs)
documents the concrete mapper settings. It is a test fixture. Do not deploy it as a realm or use its
generated credentials outside the private proof.

### Configure registrations

1. Enable the issuer's `resource-indicators` feature. Configure an exact HTTPS issuer and one public
   subject namespace for the linking and external clients. Require the authorization code flow,
   PKCE S256, explicit consent, issuer in the authorization response and a registered exact redirect.
   Disable implicit grants, direct password grants, service accounts, token exchange and refresh
   issuance for these clients. Keep dynamic registration disabled.
2. Create a distinct bearer-only resource client with its `resource_url` set to the canonical API
   resource. Include that internal audience in the access-token mapping. Keep the audience mapper
   out of ID tokens and disable its second execution on introspection. The resulting signed and
   introspected audience must contain only the canonical resource URL.
3. Register a confidential linking client with the sole redirect
   `https://workspace.example.org/api/v1/me/external-mcp/callback`. Use `openid` for this flow.
   Include the public subject and authentication time, and require a fresh login. The API verifies
   the response issuer, state, nonce, redirect, PKCE, authentication time and both signed proofs.
   It never pairs people by email or a browser-supplied user ID.
4. Give a separate confidential introspection client the exact resource URL as its client ID for
   this Keycloak profile. Both confidential clients use `client_secret_basic`. Supply distinct
   secret references. The client profile contains only identifiers and public metadata.
5. Register each reviewed external client separately. Configure only the allowed redirect URIs,
   browser origins and explicit Tandem operation scopes. Omit general profile, role and email scopes.
   Use RS256, a session-bound Bearer access token and an access lifetime of at most one hour.
   The local proof uses five minutes. The active introspection response must agree on issuer,
   subject, client, resource, token ID, issuance time, expiry, type and scope. A signed token
   with a different audience, a conflicting client or an indeterminate active status is denied.

### Configure the API

The following reserved example names illustrate a single reviewed client. Replace all origins, realm
and identifiers with the exact values of your reviewed deployment. Start at generation 1 on a new
installation. Keep the public web and API URLs consistent with the reverse proxy. Supply
`OCW_MCP_LINK_SECRET_FILE` and `OCW_MCP_INTROSPECTION_SECRET_FILE` through private read-only
mounts visible to the API process. Set each variable to its mounted file location. Neither value
belongs in the public profile, shell history, client configuration or a URL.

```dotenv
OCW_MCP_EXTERNAL=on
OCW_MCP_GENERATION=1
OCW_PUBLIC_WEB_URL=https://workspace.example.org
OCW_PUBLIC_API_URL=https://workspace.example.org
OCW_MCP_ISSUER=https://issuer.example.org/realms/workspace
OCW_MCP_RESOURCE=https://workspace.example.org/api/v1/ocw-mcp
```

Set `OCW_MCP_PROFILE` to a single JSON value matching the installation. For example, the following
public metadata describes the reviewed endpoint layout.

```json
{
  "discovery": "https://issuer.example.org/realms/workspace/.well-known/openid-configuration",
  "authorization": "https://issuer.example.org/realms/workspace/protocol/openid-connect/auth",
  "token": "https://issuer.example.org/realms/workspace/protocol/openid-connect/token",
  "keys": "https://issuer.example.org/realms/workspace/protocol/openid-connect/certs",
  "introspection": "https://issuer.example.org/realms/workspace/protocol/openid-connect/token/introspect",
  "algorithm": "RS256",
  "tokenClass": "keycloak",
  "subjectType": "public",
  "grant": "authorization_code",
  "clients": [
    {
      "id": "reviewed-client",
      "name": "Reviewed client",
      "redirects": ["https://client.example.org/return"]
    }
  ],
  "origins": ["https://client.example.org"],
  "linking": {
    "id": "workspace-link",
    "secretRef": "OCW_MCP_LINK_SECRET",
    "redirect": "https://workspace.example.org/api/v1/me/external-mcp/callback"
  },
  "inspector": {
    "id": "https://workspace.example.org/api/v1/ocw-mcp",
    "secretRef": "OCW_MCP_INTROSPECTION_SECRET"
  }
}
```

Restart the API processes with the same reviewed configuration. A new installation grants no member
access. Check `/.well-known/oauth-protected-resource/api/v1/ocw-mcp` over HTTPS. The resource,
authorization server and header-only bearer method must match the deployment. A well-formed
unauthenticated POST to `/api/v1/ocw-mcp` must receive a 401 with the matching resource metadata
challenge. A disabled installation exposes neither endpoint. The protected resource accepts stateless
MCP POSTs. No credentials are accepted in query parameters. A supplied Origin must be explicitly listed.

### Administrator and member checks

1. As an authorized administrator, open **Settings → MCP servers → External access to Tandem**.
   Confirm the issuer, resource, generation, organization and reviewed client. Select operations and
   specific target IDs. Start with **Identify the acting member** only. Confirm **Enable access**.
   Other registered clients stay disabled.
2. As the intended member, open **Settings → Security → Connected Tandem clients**. Choose
   **Connect a client**, check the authorization server, and complete its fresh login. The return
   address must be the clean Security page. Stop and report an unexpected client or server.
3. Review operations, resources and expiry. No scope is preselected. Choose only the required access
   and confirm the change privately. Authorize the external client **after** saving consent. An
   authorization issued in the same second as the consent cutoff is too old. Use a fresh authorization
   in a subsequent second. Supply the exact resource indicator in both the authorization request and
   token exchange. Use the client's own registered callback.
4. Check the tool list and `whoami` using the registered client. For an identity-only grant, no other
   tool should be offered and a write must be refused. In a disposable workspace, verify that a member of
   another organization cannot see or revoke this grant.
5. Select **Revoke access**. A previously authorized call must now fail. A member can revoke while
   the issuer is offline. Reconnecting requires new consent and a new authorization. For an organization
   withdrawal, use **Disable access** on that client and verify that its active grants disappear.
   Check upstream revocation separately. A local grant cannot override a withdrawn issuer authorization.

## Operations and recovery

* **Issuer or network unavailable.** All affected calls fail closed. Check discovery, registered
  origins and callbacks, certificate trust, resource binding, scope and introspection service health.
  Do not disable verification or retry an uncertain write. Revoke locally if access is in doubt.
* **Lost device.** Retire its pairing in Devices, remove active sessions as appropriate, revoke affected
  keys and client grants, and withdraw affected shared profiles. Review recent receipts. Pair a
  replacement device with a fresh grant. Ordinary Work Zone browser sign-ins have a separate lifecycle.
* **Suspected exposure.** Stop the task and withdraw the relevant grant. Rotate the affected material
  with its owner, review active derived contexts, and check the audit and service receipts. Keep
  incident notes to actor, affected user, organization, resource, time and outcome. Keep raw values,
  message contents, account labels and callback URLs out of reports.
* **Disable the installation.** Remove the client policy or set `OCW_MCP_EXTERNAL=off` and restart
  the API fleet. A disabled deployment fences an earlier enabled generation. Verify both public routes
  are unavailable, earlier grants fail, and current Work Zone sessions still use the paired path.
* **Upgrade or rollback.** Back up the installation and record the public configuration and last
  generation. Apply the additive `20261216073500_keys` migration through the normal migrator.
  Reuse a generation only on identical healthy restarts. Increment the positive operator generation
  for a changed profile, registration, endpoint, credential rotation or re-enable. Update all
  instances together. Old workers cannot restore access. Review client limits and require fresh
  member consent. When rolling back software, keep external access off until the deployment supports
  the same revocation checks. Never decrement the generation or restore previously withdrawn grants.
* **Audit and history.** Key history records the owner-facing sequence, including use and failure.
  Policy and operation receipts identify actors and affected resources. Use the current application
  surfaces to resolve readable names. The ledger is append-only. Repeated cleanup can retire stale
  sessions without restoring their authority. An old completed action is never undone by revocation.

## Verify a disposable installation

Use the pinned toolchain, dedicated loopback ports and audited local images. Keep the machine's
isolated test lock. Run only with synthetic accounts and the temporary setup generated by the wrapper.
Never substitute an active environment or a customer profile. On a shared host run one command at
a time and allow five seconds after each exit before requesting the lock again. The matrix leaves
this interval between batches automatically.

```sh
node scripts/keys-issuer.mjs --probe
node scripts/keys-issuer.mjs --verify
node scripts/keys-e2e.mjs --sandbox --spec e2e/tests/keys-signin.spec.ts
node scripts/keys-e2e.mjs --sandbox --mail --spec e2e/tests/keys-signin-mail.spec.ts
node scripts/keys-e2e.mjs --matrix
```

The probe exercises explicit consent, resource checks at both stages, PKCE, exact redirects,
active introspection, revocation, restart and a fresh grant. The verification journey adds the API,
browser settings, second organization and installed SDK. The matrix uses one worker, eight independent
new scenarios and eight groups of compatible regressions. It requires 194 application cases and 16
successful setups. Review all 60 named safe component images from the matrix in both themes and viewports. Only after that review, run
`node scripts/keys-evidence.mjs --reviewed <displayed-digest>` and
`node scripts/keys-evidence.mjs --verify` on the unchanged checkout. Missing cases, skipped controls,
unexpected attachments, stale input or an unreviewed visual set fail verification. Never record the
protected operation or enable automatic screenshots, traces, network dumps or video.
