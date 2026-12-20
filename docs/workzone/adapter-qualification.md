# Work Zone adapter qualification

RUNTIME-05 remains partial. Native Auto and Full access remain unverified. The [runtime controls inventory](runtime-controls-inventory.md) records what the adapters expose and the versions used for local evidence. A captured option or an accepted protocol message establishes neither live behavior nor permission to use an account.

## Permission decision

[ADR-0012](../adr/0012-full-access-mode-and-shared-devices.md) denies Full access by default. On every turn, intersect the organization cap, the device owner's opt-in, the requester's `device.full_access` decision for that device and any sharing limit. Keep agent consent, profile, outside-content and private-folder restrictions in force. A denied or absent gate rules out Full access. Apply the lowest remaining ceiling at dispatch, including on resume. A setting change or steer cannot grant independent authority.

Audit each switch, turn mode and tool action with the organization, session, device and actor. Keep the Full access badge visible to controllers. Keep secrets and absolute host paths on the device. Use a dedicated isolated host for any authorized rehearsal.

## What the offline tests establish

- Claude Agent SDK 0.3.282 uses synthetic query peers for Claude Code 2.1.287 and 2.1.332. The tests inspect launch, resume, tool guards, mode changes and opt-out at each lower or equal ceiling. The separate 2.1.289 settings capture supplies historical inventory evidence only.
- Codex 0.160.0 and 0.172.0 use simulated app-server responses. Every turn states its sandbox, review policy and reviewer. The unchanged 0.160.0 plan recording reports an automatic reviewer and is refused. One additional replay simulates the requested human reviewer for that recording. An old synthetic 0.172.0 recording without a reviewer is also refused. The two browser recordings run with their recorded read-only plan policy. These cases do not establish native support for a policy change.
- Never make live provider calls in tests. Use synthetic peers, disposable profiles and the repository's sanitized fixtures. Never copy credentials, account identifiers, workspace paths or unredacted transcripts into this register.

## Account and distribution review

Each row describes a **candidate** scope for review. The operator column identifies the role responsible for qualifying it. A listed route may be unavailable. Login does not establish eligibility. Personal use, metered API use, shared subscription use and mediation through the [ADR-0057 model proxy](../adr/0057-model-proxy-for-the-account-pool.md) require independent evidence. A pool account, successful refresh or organization opt-in cannot establish provider approval.

| CLI | Version | Account class | Auth path | Product | Operator | Intended distribution | Terms revision | Approval reference | Native result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | 2.1.287 | Personal subscription | Device login | Claude Code | Member | Desktop, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.287 | Metered | Explicit API key | Claude Code API access | Service owner | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.287 | Pooled subscription | Legacy setup-token route | Claude Code | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.287 | Mediated subscription | Organization Claude account via model proxy | Claude Code | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.332 | Personal subscription | Device login | Claude Code | Member | Desktop, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.332 | Metered | Explicit API key | Claude Code API access | Service owner | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.332 | Pooled subscription | Legacy setup-token route | Claude Code | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Claude Code | 2.1.332 | Mediated subscription | Organization Claude account via model proxy | Claude Code | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.160.0 | Personal subscription | Device login | Codex | Member | Desktop, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.160.0 | Metered | Explicit API key | Codex API access | Service owner | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.160.0 | Pooled subscription | Isolated device slot | Codex | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.160.0 | Mediated subscription | Server-held ChatGPT account via model proxy | Codex | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.172.0 | Personal subscription | Device login | Codex | Member | Desktop, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.172.0 | Metered | Explicit API key | Codex API access | Service owner | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.172.0 | Pooled subscription | Isolated device slot | Codex | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |
| Codex | 0.172.0 | Mediated subscription | Server-held ChatGPT account via model proxy | Codex | Organization admin | Self-hosted, local CLI | Unreviewed | Unreviewed | Open |

[ADR-0034](../adr/0034-public-releases-and-bundled-claude-agent-sdk.md) records the owner's 2026-11-05 exception for distributing the Claude Agent SDK and its platform package with the desktop app. The headless installer obtains the SDK on the operator's host. This decision covers the SDK package only. Never package vendor CLI binaries as standalone payloads or substitute a bundled CLI for the operator's approved local installation. The exception grants no account, pooling, proxy or provider authorization.

## Closing one row

1. Have the authorized operator review the exact CLI build, SDK where applicable, provider product, account class, authentication path, operator and distribution. Record the applicable terms revision and a non-sensitive approval reference only after review. Leave unreviewed, unsupported or disputed combinations open. Create independent rows for additional products, operators or distributions.
2. After authorization, compare the intended and effective behavior on an eligible, isolated host. Record the host platform, date, operator role, allowed scope, observed result and sanitized evidence reference. Check normal modes, native Auto, Full access with every gate, missing-gate denial, downgrade, idle wake, reviewer restoration and local opt-out. Check the audit trail and normalized settings.
3. A reviewer can close only the observed scope. Keep all other rows open. Recheck after a version, terms, operator, account, policy or distribution change. Track release authorization separately.
