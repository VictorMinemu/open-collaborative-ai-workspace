# Phase 9 · Desktop Shell and Adapter Hardening — Research

<!-- DATA_twpmbt2q_START -->
**Researched** 2026-12-14 · **Confidence** MEDIUM · **Domain** Electron, Local Runtime and Work Zone on the combined working tree. The reference commit was `4cd8c086e` with integration edits present. No execution or release approval is implied. [VERIFIED: git rev-parse --short HEAD and git status --short] [VERIFIED: .planning/STATE.md:4-11,28-37] `status: executing`
<!-- DATA_twpmbt2q_END -->

<user_constraints>
## User Constraints

<!-- DATA_yhnefz29_START -->
- Use the seven requirements below and the accepted project decisions. There is no separate discussion record in this initialization. [VERIFIED: GSD init.phase-op 9] `"has_context": false` [VERIFIED: .planning/ROADMAP.md:3165-3181] `RUNTIME-05, RUNTIME-08, RUNTIME-10, DESK-01, DESK-02, DESK-04, DESK-05`
- Plan now. Execute on the integrated baseline once the reviewed DEV-01 handoff lands. Reserve shared files with Phase 8, especially protocol exports, daemon, session service, launch, identity, migrations and lockfile. Both phases precede Phase 10. Keep editor launch and the expanded notification matrix in Phase 11. [VERIFIED: .planning/ROADMAP.md:38-40,3169-3171,3187-3188,3206] `packages/protocol` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:62-87,110-116] `Start with DEV-01.`
- Keep 07.29–07.39 acceptance and the one combined review separate from this planning work. Respect file ownership, locks, isolated profiles, private receipts and operator storage. No external CI during these waves. [VERIFIED: AGENTS.md:141-161] `First finish 07.29–07.39.` [VERIFIED: .planning/research/DELIVERY-QUEUE.md:11-25] `Keep external CI off during the waves.`
<!-- DATA_yhnefz29_END -->

</user_constraints>

## Summary

<!-- DATA_ooqlg7h2_START -->
Build on the existing detached daemon, policy resolver, Git adapter and platform updaters. The pivotal changes are physical checkout ownership, a packaged application that can authenticate without remote workspace documents, and continuity across shell loss. Start with an ordinary session on the existing authenticated link. Prove the current end-to-end decision and one writer before changing the launch or updater. [VERIFIED: docs/prd/PRD.md:939-964,1196-1266,1582-1603,3829-3836] `Multiple controllers, one execution authority.` [VERIFIED: docs/adr/0005-local-runtime-daemon-process-model.md:20-38] `standalone Node process with no Electron imports`
<!-- DATA_ooqlg7h2_END -->

<!-- DATA_5vbmlxxy_START -->
**Resolve two misleading baselines.** ADR-0012 explicitly superseded the old absolute bypass ban. The permitted exception is narrow and audited. Windows already selects a pipe and the app already downloads updates. Their remaining acceptance requires authenticated controls, publisher verification and an actual install. Do not use the older traceability notes as implementation specifications. [VERIFIED: .planning/REQUIREMENTS.md:1119-1129] `no socket token, no named pipe` [VERIFIED: docs/adr/0012-full-access-mode-and-shared-devices.md:3-5,24-43] `checked server-side on every turn` [VERIFIED: apps/local-runtime/src/control-socket.ts:162-164] `process.platform === "win32"` [VERIFIED: apps/desktop/src/main/app-update.ts:358-375,434-446] `await updater.downloadUpdate()`
<!-- DATA_5vbmlxxy_END -->

<!-- DATA_8y2dru9d_START -->
**Primary recommendation** — Make one small, complete journey the first acceptance target. A paired device admits a policy-limited turn, reports a stable starting revision, refuses a competing writer, reattaches after interruption and finishes exactly once. Repeat it from the installed bundle with the previous release's protected state. Keep live qualification open where platform evidence is outstanding. [VERIFIED: .planning/ROADMAP.md:3172-3180] `N-1 → N`
<!-- DATA_8y2dru9d_END -->

## Architectural Responsibility Map

<!-- DATA_ish06bu2_START -->
| Capability | Primary tier | Secondary tier | Responsibility |
|---|---|---|---|
| Turn authorization | API and resolver | Local Runtime adapters | Decide the author's current cap at dispatch. Apply it locally or refuse. [VERIFIED: docs/adr/0013-work-zone-session-settings-protocol.md:35-45] `PromptPayload.permissionMode` |
| Checkout and Git | Device daemon | API and tenant database | Bind one physical tree, retain its starting revision, expose authorized summaries. [VERIFIED: docs/prd/PRD.md:958-964,1595-1603] `Commit at session start` |
| Workspace | Bundled renderer | Electron main and web UI | Share React components and data contracts. Reserve native effects for the checked main process. [VERIFIED: docs/prd/PRD.md:518-530,3834-3836] `a bundled Vite build` |
| Local control | Main and daemon | OS identity and kernel transport | Authenticate each direction, supervise the one child and preserve local-only channels. [VERIFIED: docs/adr/0005-local-runtime-daemon-process-model.md:20-27] `per-install token` |
| Sleep and resume | Device Link and API | Desktop power events, durable queue | Reconcile current inventory and committed events before dispatch. [VERIFIED: docs/prd/PRD.md:3683-3693] `persisted queue` |
| Distribution | Protected release jobs | OS verifier and updater | Authenticate final bytes and publisher before install and exercise recovery. [VERIFIED: docs/adr/0046-desktop-app-self-update.md:151-165,191-194] `Developer ID and Authenticode` |
<!-- DATA_ish06bu2_END -->

<phase_requirements>
## Phase Requirements

<!-- DATA_9tzmvg1z_START -->
| ID | Description in the register | Research support and acceptance |
|---|---|---|
| RUNTIME-05 | Adapters map Claude Code and Codex permission modes onto a common `permissionMode` enum; no adapter ever enables a bypass-permissions mode, and org policy can cap the mode (PITFALLS 5) | Reconcile with ADR-0012. Prove no unauthorized bypass across both adapters. [VERIFIED: .planning/REQUIREMENTS.md:236-236] |
| RUNTIME-08 | Git adapter reports repository, branch, base commit, current commit, dirty state, changed files and diff on demand, and can create a worktree/branch per session under the app's worktree directory (PRD §42, FEATURES gap) | Snapshot the actual starting checkout. Preserve the existing working-copy diff. [VERIFIED: .planning/REQUIREMENTS.md:239-239] |
| RUNTIME-10 | At most one active runtime per registered project path; a second session on the same repo is offered a worktree | Test aliases, two processes and explicit recovery on a separate copy. [VERIFIED: .planning/REQUIREMENTS.md:241-241] |
| DESK-01 | Electron desktop app (macOS, Windows, Linux) with a bundled renderer sharing UI packages with web; it never loads the remote web site (PRD §10.1) | Bundle every privileged workspace window. Verify route, session and network boundaries. [VERIFIED: .planning/REQUIREMENTS.md:245-245] |
| DESK-02 | Desktop app supervises the daemon, shows its status, and talks to it over a Unix socket / named pipe with a token (no open localhost TCP port) | Separate install authority from relay credentials, tool grants and private folders. [VERIFIED: .planning/REQUIREMENTS.md:246-246] |
| DESK-04 | CI produces signed and notarized builds with an auto-update feed and an `N-1 → N` update test; device secrets use OS-encrypted storage; hardened webPreferences and fuses | Verify protected storage and installed artifacts per OS, then perform a real update. [VERIFIED: .planning/REQUIREMENTS.md:248-248] |
| DESK-05 | Desktop app handles suspend/resume: sessions move to `host_offline` on sleep and reattach on wake, never `failed` | Distinguish sleep from daemon death, revocation and a private-folder shutdown. [VERIFIED: .planning/REQUIREMENTS.md:249-249] |
<!-- DATA_9tzmvg1z_END -->

</phase_requirements>

## Project Constraints (from AGENTS.md)

<!-- DATA_j1ncv4m3_START -->
- Preserve cloud-owned sessions, queues, history, permissions and audit. Keep agents as identities. Local execution, Git, files, terminal and absolute paths stay on the device. One executor per tree. Use stable IDs, data minimization, self-hostable services and the Agent Channel API for bots. Intersect permissions with explicit denial first. Audit each sensitive action with actor, resource, result, organization, device, session and time. [VERIFIED: AGENTS.md:5-32] `No concurrent writers.` `SecretReference`
- Use strict TypeScript, Zod at boundaries, shared contracts, normalized event fixtures per pinned version and adapters for vendor internals. Preserve unknown events as `runtime.raw` and sanitize every outbound field with `contain()` and `redact()`. Preserve the existing runtime catalog, between-turn settings, steering semantics, on-device CLI maintenance and update authority. [VERIFIED: AGENTS.md:34-41,57-68,104-125] [VERIFIED: docs/workzone/runtime-controls-inventory.md:8-19,48-71]
- Follow the authoritative PRD. Keep English code, docs and commits, small Conventional Commits, and new numbered ADRs for architectural changes. Supersede accepted records. Keep module boundaries via public `index.ts`, explicit wiring, shared Zod schemas and derived types. Keep `withTenant()`, application-role RLS and a cross-tenant negative for each affected query. No unexplained `any` or `@ts-ignore`. [VERIFIED: AGENTS.md:36-42,83-125]
- Preserve all existing feature-specific decisions where this phase touches them, especially proxy-only accounts, scoped grants, files and previews, quick chat, private views, isolation, temporary projects, approved folder changes, device revocation and ordered shutdown. Keep credentials out of source, prompts, logs, receipts and renderer IPC. Never relax a security check for coverage. No daemon TCP listener, raw CLI scraping, unapproved plugin, arbitrary outbound destination or direct model integration. Use local synthetic identities. Destructive commands, non-ephemeral migrations and pushes to main require explicit confirmation. [VERIFIED: AGENTS.md:44-79,127-139] `Never expose a listening TCP port for the daemon`
- Use the GSD progress, planning and execution workflows. Keep generated blocks intact. Reproduce first with colocated tests, then test both sides with real disposable services where applicable. Guard, typecheck, run integration serially and require `pnpm verify` on the combined change before any commit. Record revision, commands, skips, coverage and unresolved gates. Use one writer per file, one browser contender, the machine lock and the existing capacity checks. Keep AGENTS under 200 lines. [VERIFIED: AGENTS.md:91-103,113-116,141-162] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:18-25]
<!-- DATA_j1ncv4m3_END -->

## Standard Stack

### Core and supporting tools

<!-- DATA_2rvse3qa_START -->
Use project pins for the first reproduction. Keep upgrades separate from the behavioral changes and review security maintenance before a signed release. Platform qualification requires the native runs below. [VERIFIED: AGENTS.md:34-43] [VERIFIED: .nvmrc:1-1] `24.22.1` [VERIFIED: package.json:5-5,36-41] `pnpm@12.8.1`
<!-- DATA_2rvse3qa_END -->

<!-- DATA_9hbniij9_START -->
| Area | Existing pins and purpose | Source |
|---|---|---|
| Desktop | `"electron": "44.4.5"`, `"electron-builder": "26.16.1"`, `"electron-updater": "6.8.11"`, `"esbuild": "0.28.2"`. Keep the existing main and preload build and explicit platform updater factory. | [VERIFIED: apps/desktop/package.json:26-37] [VERIFIED: apps/desktop/scripts/build.mjs:29-70] |
| Shared renderer | `"react": "19.3.0"`, `"react-dom": "19.3.0"`, `"next": "16.3.6"` on web. Use the existing lock resolution `vite@8.3.1` for a direct desktop build dependency after the check below. | [VERIFIED: apps/web/package.json:25-42] [VERIFIED: pnpm-lock.yaml:6107-6113] [CITED: [Vite production build](https://vite.dev/guide/build)] |
| Daemon | `"@anthropic-ai/claude-agent-sdk": "0.3.282"`. Exercise Claude CLI `2.1.332` and Codex `0.172.0` plus compatibility floors `2.1.287` and `0.160.0`. Keep generated RPC types and offline fixtures separate from subscription evidence. | [VERIFIED: apps/local-runtime/package.json:15-36] [VERIFIED: packages/contracts/src/runtime-controls/index.ts:32-40] [VERIFIED: packages/contracts/src/runtime-maintenance.ts:152-179] [VERIFIED: docs/workzone/runtime-controls-inventory.md:21-38,48-65] |
| Tests and schemas | `"typescript": "7.0.2"`, `"zod": "4.6.5"`, `"vitest": "5.0.2"` and `"@playwright/test": "1.64.1"`. | [VERIFIED: apps/desktop/package.json:26-37] |
<!-- DATA_9hbniij9_END -->

## Package Legitimacy Audit

<!-- DATA_9dl6h11y_START -->
The only proposed direct third-party additions are references to existing locked renderer dependencies. No package installation was performed. The unversioned GSD command checks the current dist-tag. The same GSD module also accepted a version as a separate input and was run for each exact repository pin. [VERIFIED: GSD package-legitimacy check, version-aware checkPackages and npm view, 2026-12-14] `too-new` [CITED: [Vite installation](https://vite.dev/guide/)] [CITED: [React installation](https://react.dev/learn/add-react-to-an-existing-project)]
<!-- DATA_9dl6h11y_END -->

<!-- DATA_0xc7chab_START -->
| npm input | Pin published | Current registry tag and date | Weekly downloads and source | Verdict and disposition |
|---|---|---|---|---|
| `vite` [WARNING: flagged as suspicious — verify before using.] | 8.3.1, 2026-09-24 | 8.4.3, 2026-12-14 | 315,488,186 · [vitejs/vite](https://github.com/vitejs/vite) | Latest SUS due to age. Locked version OK in the version-specific check. Keep `checkpoint:human-verify` before introducing the direct dependency while the CLI flag persists. Do not install the new tag. [CITED: [Vite](https://vite.dev/guide/)] |
| `react` and `react-dom` | 19.3.0, 2026-09-09 | 19.3.1, 2026-10-14 | 293,771,700 and 278,239,010 · [react/react](https://github.com/react/react) | Both OK on both checks. Reuse the web versions. [VERIFIED: npm registry] [CITED: [React](https://react.dev/learn/add-react-to-an-existing-project)] |
<!-- DATA_0xc7chab_END -->

<!-- DATA_tqtjvpko_START -->
GSD reported `postinstall: null` for these exact inputs. The npm postinstall queries printed no scripts. No SLOP verdict. One writer should review the importer-only lock change, license and workspace age policy and prove a frozen offline rebuild. Do not add a renderer framework, native package or update service without its own audit. [VERIFIED: GSD package-legitimacy and npm view probes, 2026-12-14]
<!-- DATA_tqtjvpko_END -->

<!-- DATA_quk7y8xn_START -->
For reproducibility, the npm metadata probe returned pin publication dates of 2026-09-23 for Electron, 2026-09-07 for the builder, 2026-10-20 for the updater, 2026-08-08 for esbuild, 2026-09-24 for the Claude SDK, 2026-07-08 for TypeScript, 2026-09-13 for Zod, 2026-09-25 for Vitest and 2026-10-14 for Playwright Test. Keep the SDK distribution exception distinct from permission to route users' accounts. [VERIFIED: npm registry metadata for existing manifest versions, 2026-12-14] [VERIFIED: docs/adr/0034-public-releases-and-bundled-claude-agent-sdk.md:16-22,33-36] `owner confirmed the exception for this distribution`
<!-- DATA_quk7y8xn_END -->

## Architecture Patterns

### System Architecture Diagram

<!-- DATA_9o4y80jr_START -->
Proposed responsibilities follow the device and session boundaries in the PRD and ADRs. [VERIFIED: docs/prd/PRD.md:939-964,1196-1266,3268-3286] [VERIFIED: docs/adr/0005-local-runtime-daemon-process-model.md:20-27]
<!-- DATA_9o4y80jr_END -->

~~~text
Web or bundled renderer → authenticated API → live policy, audience and queue in PostgreSQL
                                │ deny → fixed refusal and audit
                                ↓ allowed
                         current Device Link ⇄ committed events, receipts and recovery
                                ↓
Host power → desktop main ⇄ authenticated local control ⇄ detached daemon
                                                             ↓
                                            recheck grant and local mode
                                                             ↓
                                       hold the actual checkout exclusively
                                         ├ busy → offer eligible separate copy
                                         └ acquired → pin base → one adapter → local Git
                                                                  ↓
                                                sanitize, bound and report → API → viewers

Protected release job → native signing, tickets and signed metadata → release feed
         → verify cached or fresh artifact → idle hold → stop safely → install → reopen
                  └ failed proof → preserve installed copy and release the matching hold
~~~

### Recommended project structure and ordering

Keep changes in the existing owners below. New files, schema names and design choices in recommendations are proposals. Do not allocate migration or ADR numbers until the combined tree and the Phase 8 owners agree.

<!-- DATA_0zi32riz_START -->
1. **Take the Phase 8 contract.** Require 08-01 through 08-04 evidence on both production endpoints, the API image and bundled daemon. Import the named `@ocw/protocol` surface over the same `@ocw/contracts` Zod objects. Keep legacy imports valid. The handoff specifies `supportsSteer`, `supportsResume`, `supportsImages` and `supportsPermissionModes` as a bounded mode list for the last field. Preserve absent versus empty inventory, negotiated `resume: 1`, `resume.ack`, committed per-session cursors, command outcome deduplication and independent ordered shutdown. These are planned interfaces, pending proof. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-01-PLAN.md:83-100] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-02-PLAN.md:82-95] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-03-PLAN.md:74-86] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-04-PLAN.md:80-108,128-139]
2. **Start independent work after that handoff.** Prove policy and checkout behavior on one real paired-device path with synthetic runtimes. In parallel, test packaged navigation, authentication and the standalone launcher on isolated inputs. Integrate the identity handoff with 08-16 before changing shared launch and storage paths. Keep explicit retirement decisions with 08-22 through 08-25. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-16-PLAN.md:82-113] `Keep descriptor 3` [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md:76-83,94-107] `If the evidence is stale or incomplete, keep the fallback.`
3. **Finish local control before lifecycle work.** Prove authenticated re-adoption and folder behavior before simulating power loss, then test real sleep. Require a standalone launch and swap helper on each packaging target before flipping fuses. Sign only final contents. Run the previous-to-current upgrade after all these paths converge. [VERIFIED: .planning/ROADMAP.md:3172-3180] [VERIFIED: docs/adr/0046-desktop-app-self-update.md:93-118,191-209]
<!-- DATA_0zi32riz_END -->

### RUNTIME-05 · Resolve the old requirement once

<!-- DATA_2xip58c8_START -->
The actual enum is `["default", "acceptEdits", "plan", "auto", "fullAccess"]`. Use `PERMISSION_MODE_RANK` and `minMode`. Enum order is different from privilege order. The default policy has `allowedPermissionModes: ["plan", "default", "acceptEdits", "auto"]` and `allowFullAccess: false`. Do not introduce the prose spelling from ADR-0012 on the wire. Align the register and acceptance notes with the accepted exception in a tracked documentation change before claiming closure. [VERIFIED: packages/contracts/src/session-events.ts:24-43] [VERIFIED: packages/contracts/src/work-zone-policy.ts:50-58,111-119] [VERIFIED: docs/adr/0012-full-access-mode-and-shared-devices.md:3-5,24-43]
<!-- DATA_2xip58c8_END -->

<!-- DATA_wgblfctv_START -->
| Boundary | Current path and test to extend |
|---|---|
| Decision | `ctx.policy.allowFullAccess`, `ctx.deviceOptIn`, `ctx.modeCap`, `ctx.fullAccessGrain`, catalog, inventory and agent layer constrain selection. At dispatch `this.authorTurn(tx, s, next, policy)` evaluates the queued author. Test policy or grant loss between selection, enqueue, dispatch, steer and reconnect. A disjoint allowed set refuses the turn and advances the queue. [VERIFIED: apps/api/src/modules/work-session/controls.ts:157-185] [VERIFIED: apps/api/src/modules/work-session/service.ts:1325-1344] [VERIFIED: apps/api/src/modules/work-session/turn-mode.int.test.ts:193-309,357-477] |
| Bot and folder restrictions | Keep per-bot consent, sponsor, profile cap and administrator `actOnOutsideContent`. A tainted explicit Full access start off the isolated service returns `"outside_content_bypass"`. A desktop cannot claim service isolation. Preserve native-folder mode rejection and the proposal fallback. [VERIFIED: docs/adr/0038-bot-work-zone-orchestration.md:91-114,226-235] [VERIFIED: apps/api/src/modules/agent-channel/work-sessions.ts:241-261,440-457] [VERIFIED: apps/local-runtime/src/codex/mode-policy.ts:48-50] [VERIFIED: apps/local-runtime/src/daemon.ts:1605-1608] |
| Device | `this.refuseFullAccess(payload.permissionMode)` precedes start. Recheck configure and prompt, then race an opt-out while an update gate holds a command. Prove a late report cannot restore elevated privilege or dispatch a second turn. [VERIFIED: apps/local-runtime/src/daemon.ts:2065-2090,2567-2570,2700-2721,2782-2801] [VERIFIED: apps/local-runtime/src/daemon.test.ts:1150-1158,1378-1445] |
| Claude Code | Inspect the captured SDK options, relaunch when crossing the bypass boundary and retain deny rules plus `PreToolUse`. The exclusive authorized launch uses `"bypassPermissions"` with `allowDangerouslySkipPermissions: bypass`. Assert an unapproved runtime readback aborts. [VERIFIED: apps/local-runtime/src/claude/claude-runtime.ts:16-27,770-802,831-846,932-944] |
| Codex | Table-test the thread, resume and turn overrides. Restricted policies explicitly set reviewer and sandbox. Only the authorized row uses `sandbox: "danger-full-access"` and `approvalPolicy: "never"`. Prove downgrade after an elevated turn cannot inherit a sticky setting. [VERIFIED: apps/local-runtime/src/codex/mode-policy.ts:48-95] [VERIFIED: apps/local-runtime/src/codex/codex-runtime.ts:1423-1426,1642-1651] |
<!-- DATA_wgblfctv_END -->

<!-- DATA_dievrhm4_START -->
Keep slash settings on the audited configuration path. Preserve the inventory generator, disabled reasons, controller badge, recorded requested and effective modes, and reauthorization after policy changes. Fixture assertions on the gated launch parameters can run offline. Actual Full access and Codex Auto review behavior remain separate owner checks on eligible isolated targets. [VERIFIED: docs/adr/0013-work-zone-session-settings-protocol.md:22-53] `session.configure`, `session.settings` [VERIFIED: docs/workzone/runtime-controls-inventory.md:48-71,90-97,117-123,143-143] `Full access (both runtimes) and Codex Auto's reviewer behaviour`
<!-- DATA_dievrhm4_END -->

<!-- DATA_os4y1nim_START -->
**Linux preflight.** The current detector runs `["--version"]` and `["login", "status"]`. Add a bounded, non-mutating sandbox probe for the selected executable at discovery and after maintenance, with fixed arguments, disposable data and a scrubbed environment. Exercise the runtime's actual restricted path with a harmless operation, no provider turn. Publish a fixed unavailable reason through existing compatibility and block launch when isolation fails, including a pooled login. Do not infer capability from file existence or automatically elevate to work around a refusal. [VERIFIED: apps/local-runtime/src/codex/detect.ts:19-35] [VERIFIED: .planning/research/PITFALLS.md:342-342] `bwrap`
<!-- DATA_os4y1nim_END -->

<!-- DATA_iljg4dm7_START -->
For the pinned Codex, ordinary sandboxing can find system bubblewrap or use its bundled helper. Test both, an unusable user namespace and the unsupported WSL1 branch. Distinguish transparent TCP's additional requirements. Keep the private-folder service gate independent. It requires `"/usr/bin/bwrap"`, a delegated cgroup and a bounded volume. Do not infer private-folder readiness from the desktop probe. [CITED: [Codex 0.172.0 Linux sandbox](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/linux-sandbox/README.md)] [CITED: [bubblewrap](https://github.com/containers/bubblewrap)] [VERIFIED: apps/local-runtime/src/local-folders/linux.ts:23-34,149-174] [VERIFIED: docs/adr/0072-local-folders.md:23-33]
<!-- DATA_iljg4dm7_END -->

### RUNTIME-08 and RUNTIME-10 · Bind Git data to one physical checkout

<!-- DATA_041y5jly_START -->
**The starting revision is the commit at successful admission.** Use `isRepo`, `branch`, `remote: sanitizeRemoteUrl(remote)` and `dirty: status.length > 0` for local discovery. Keep raw remotes and credentials off the wire. The current `headSha` comes from `["rev-parse", "--verify", "-q", "HEAD"]`. Both file status and patch helpers compare against a moving `"HEAD"` or a fixed empty-tree hash. A linked tree is created under `".ocw-worktrees"`. Existing reuse checks `existsSync(join(path, ".git"))` and the branch suffix is truncated by `.slice(0, 12)`. Test two different IDs with the same prefix so a second session cannot take a previous branch. [VERIFIED: docs/prd/PRD.md:1582-1603] `Commit at session start` [VERIFIED: apps/local-runtime/src/git.ts:10-12,85-109,163-181,200-224,240-265]
<!-- DATA_041y5jly_END -->

<!-- DATA_aisrjrse_START -->
1. **Resolve safely.** Revalidate the registered path and private-folder exclusion at start. Use the canonical Git working-tree root, including when registration names a nested directory. For a non-repository resolve the physical directory and check overlapping writers. Bind native volume and directory identity to handle case aliases, links, junctions and a renamed tree. Recheck after acquiring ownership and before writes. A common Git metadata directory identifies related worktrees and cannot distinguish them. Never send that identity or path off-device. [VERIFIED: apps/local-runtime/src/config.ts:477-496] `realpath(resolve(path))` [VERIFIED: apps/local-runtime/src/local-folders/roots.ts:65-80] `assertProjectClear` [CITED: [Git revision parsing](https://git-scm.com/docs/git-rev-parse)] [CITED: [Git worktrees](https://git-scm.com/docs/git-worktree)]
2. **Claim before effects.** The current `this.sessions.has(cmd.sessionId)` guard and `this.inSessionOrder(cmd.sessionId, () => this.execute(cmd))` pattern serialize by session. Different session IDs can name the same checkout. Require process-local reservation plus an OS-held exclusive lock keyed by actual tree identity, shared across concurrent daemon instances for the user, independent of the selected profile. Fail closed if ownership cannot be established. Use a short, separately ordered allocation lock for linked-tree creation, verify the tree and branch through Git's machine-readable worktree list and reject unexpected links or preexisting targets. Hold the resulting checkout through idle, prompts, file writes, runtime retirement, sleep and reconnect. [VERIFIED: apps/local-runtime/src/daemon.ts:1988-2006,2142-2166,2782-2838] `this.sessionChains.get(sessionId)` [VERIFIED: apps/local-runtime/src/local-folders/locks.ts:89-104] `lock.assertHeld()` [CITED: [Linux file locks](https://man7.org/linux/man-pages/man2/flock.2.html)] [CITED: [Windows byte-range locks](https://learn.microsoft.com/en-us/windows/win32/fileio/locking-and-unlocking-byte-ranges-in-files)]
3. **Fence cleanup.** Bind ownership to session, instance and generation. A duplicate start joins the same outcome. A stale callback cannot release a successor. Release only after partial launch cleanup or confirmed descendant exit. On daemon death require proof orphaned writers are gone before takeover. Never recover from the age of a pidfile alone. Keep folder generation and recovery rules separate. [VERIFIED: apps/local-runtime/src/daemon.ts:1810-1822,2878-2893] `this.endSession(cmd.sessionId)` [VERIFIED: docs/adr/0072-local-folders.md:41-47] `Exclude overlapping physical writers.`
4. **Pin after selection, before runtime mutation.** For an isolated start capture the exact selected commit, create from it, verify the resulting checkout and preserve a protected per-session binding across daemon restart. Mark the base once, independently of subsequent HEAD moves and dirty edits. Represent an unborn repository separately from a non-Git project or a legacy unknown base. Never backfill old sessions from current HEAD. Preserve the existing dirty diff behavior. If exposing a cumulative diff, give it a distinct explicit comparison and calculate both its file list and patch against the same revision. Test detached HEAD, staged plus unstaged edits, binary, rename, deletion, untracked symlink, no commits, no Git, bounded UTF-8 and repository hash format. [VERIFIED: apps/local-runtime/src/git.ts:85-109,148-181,200-224,240-265] `EMPTY_TREE` [VERIFIED: apps/local-runtime/src/git.test.ts:38-83] `creates an idempotent per-session worktree on its own branch, excluded locally`
5. **Carry through both projections.** Extend the negotiated start evidence and `DiffResultFrame`, then `WorkSessionDiff` and `WorkSessionChanges`. Prefer additive optional fields with strict digest validation, an explicit eligibility state and the existing opaque project ID. Add tenant-scoped immutable capture to the session row if needed for durable display. Reject conflicting later base values. Preserve unknown legacy values, bind replies to device, command and session, reauthorize when asynchronous replies return, validate both rename paths and sanitize before imposing byte and item caps. [VERIFIED: packages/contracts/src/device-link.ts:428-441,947-960] `headSha: z.string().max(64).nullable().optional()` [VERIFIED: packages/contracts/src/work-session.ts:520-536,549-559] [VERIFIED: packages/db/src/schema/app.ts:2235-2249] `branch: text("branch")` [VERIFIED: apps/api/src/modules/device/hub.ts:1173-1192] `"diff.request"` [VERIFIED: apps/api/src/modules/work-session/routes.ts:939-985] `"/work-sessions/:id/diff"` [VERIFIED: apps/api/src/modules/work-session/service.ts:3029-3060] `headSha: frame.headSha ?? null`
6. **Prevent checkout substitution.** When inactive, the daemon can fall back to `cwd = project.path`. For an isolated or mismatched historical session resolve only the previously bound tree or return unavailable. Keep the non-Git result `git: false`. Never infer clean status from a truncated list. Preserve `boundDiffFrame(sanitizeValue(frame, roots), DEVICE_LINK_MAX_DEVICE_FRAME_BYTES)`. Keep independent diff permission work coordinated with Phase 10. [VERIFIED: apps/local-runtime/src/daemon.ts:3023-3067] [VERIFIED: apps/local-runtime/src/diff-frame.ts:46-60] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:103-103] `WZ-10`
7. **Make the refusal actionable.** A failed start currently calls `this.failInFlight(tx, s, "The session could not start")` then sets `"failed"`. Add a typed, path-free contention result and an authorized offer before the terminal fallback. Reuse `"Work in a separate copy"` for a committed Git project. Show a wait or stop option otherwise. Keep the pending intent and files single-use, refresh policy on confirmation, do not reveal the competing session, and never start a second copy silently. Test a late device refusal as well as a collision known before creation. [VERIFIED: apps/api/src/modules/work-session/service.ts:2746-2770] [VERIFIED: apps/web/components/work-zone/new-session/model.ts:449-463] `worktree: separateCopy(d.folder, d.worktree).checked` [VERIFIED: apps/web/components/work-zone/new-session/surfaces.test.tsx:168-178]
<!-- DATA_aisrjrse_END -->

### DESK-01 · Package the workspace and keep the web client working

<!-- DATA_k0ptjxg1_START -->
- **Baseline.** The browser build emits onboarding and offline entries. Main still selects `target ?? store.config.webUrl`. Quick chat, detached chat and detached files each call `win.loadURL(url)`. Replace the destination builder in all four paths and the offline retry, including activation, deep links and server switching. A bundled loader which subsequently requests the remote application document fails acceptance. [VERIFIED: apps/desktop/scripts/build.mjs:59-80] `"renderer/onboarding/offline"` [VERIFIED: apps/desktop/src/main/index.ts:874-933,948-985,1035-1080] [VERIFIED: apps/desktop/src/main/quick-chat-window.ts:20-36] `/agent/quick?window=quick` [VERIFIED: apps/desktop/src/main/file-window.ts:38-67] `?window=1`
- **Shared client.** Extract the existing client shell, route views and providers in vertical slices into a shared workspace with explicit router, configuration and transport inputs. Keep server-only Next imports at the web edge. Start with sign-in, project selection, session controls and one working conversation. Then port every reachable route including settings, detached views and denied states. Compare route inventory before cutting over. Keep UI primitives, themes, fonts, local PDF workers, accessibility and responsive behavior identical. Preserve web tests and both web and daemon builds. [VERIFIED: apps/web/app/(app)/layout.tsx:1-23] `"next/navigation"`, `AppShell`, `QuickChat`, `FileWindow` [VERIFIED: apps/web/app/providers.tsx:12-49] `ConfigProvider`, `QueryClientProvider`, `RealtimeProvider` [VERIFIED: apps/web/lib/config.tsx:9-28] `getRuntimeConfig` [VERIFIED: apps/web/AGENTS.md:1-7] `node_modules/next/dist/docs/`
- **Prove authentication first.** Web REST uses `credentials: "include"`. The web socket obtains a separate short-lived token from `/api/auth/token`. Server origins and the authentication library both enforce trust. Use a dedicated Electron session per configured workspace with a secure standard application scheme and fixed asset manifest. Register the scheme before ready and install handlers and guards on the actual session. Expose only typed data operations to the exact caller. Keep REST cookies in the protected session and bind requests to the configured API, methods and approved resources. Exercise session renewal, CSRF, WebSocket origin checks, sign-out, upload/download, export, account switch and server replacement before broad UI extraction. Do not allow arbitrary URL forwarding, wildcard origins, disabled web security or credential forwarding on redirects. [VERIFIED: apps/web/lib/api.ts:94-107] [VERIFIED: apps/web/lib/auth-token.ts:30-50] [VERIFIED: apps/api/src/app.ts:328-338] `env.OCW_PUBLIC_WEB_URL` [VERIFIED: apps/api/src/modules/identity/auth.ts:94-99] `trustedOrigins` [CITED: [Electron protocol handling](https://www.electronjs.org/docs/latest/api/protocol)] [CITED: [Electron sessions](https://www.electronjs.org/docs/latest/api/session)]
- **Origin qualification.** [ASSUMED] A1 — The proposed application scheme can preserve authenticated flows and embedded viewer parent policies on all three targets. Require an isolated packaged proof. Resolve any incompatibility through the API and existing viewer owners before rollout. Preserve deny-by-default permissions, exact sender, main frame, current origin, route and generation checks across async work. Keep top-level HTML, scripts and styles local. Restrict remote frame exceptions to reviewed cookie-free previews and mini apps, never a privileged web application. Invalidate quick chat, file views, grants, remembered context and caches on session or host change. [VERIFIED: apps/desktop/src/main/security.ts:19-34,45-89,92-149] `frame !== expected.mainFrame` [VERIFIED: apps/desktop/src/main/index.ts:1086-1129] `navigation === folderNavigation` [VERIFIED: docs/adr/0069-chat-ergonomics.md:100-112] `ocw:quick-chat-size` [VERIFIED: docs/adr/0073-mini-apps.md:5-5,33-35] `Proposed.` [CITED: [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security)]
- **Measurable gate.** Run the application with the web document origin unavailable and the API reachable. Assert the main and detached documents and executable resources come exclusively from the package. Then take the API offline, cold-start, restore service and prove retry, focus and no stale private data. Verify local onboarding and limited native actions continue to work, including rejection from a child or replaced window. A prior isolated smoke used `a mock` keychain and covered revoked sharing in two views. Reproduce it with the packaged shell. [VERIFIED: .planning/research/AGENTES-INTEGRATION.md:107-113] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:13-16,84-87]
<!-- DATA_k0ptjxg1_END -->

### DESK-02 and DESK-05 · Authenticate, adopt, then handle power transitions

<!-- DATA_0vnp4vl5_START -->
**ADR-0005 validation result.** Phase 1 demonstrated a Mac arm64 detached child, tray, restart and local status. Deviation D-5 records `Quitting the app stops the daemon`. The build used Electron as Node, an ad-hoc Mac identity and remote workspace content. Current startup still invokes `reapStaleDaemon(pidfile)` before `probeDaemon()`. Closing all windows on non-Mac calls `app.quit()` and the quit path stops the supervised child. Treat the detached process as demonstrated only on that target. Surviving a shell restart needs its own proof. [VERIFIED: .planning/REQUIREMENTS.md:47-47,1115-1116] `SLICE-16` [VERIFIED: .planning/phases/01-mvp-0-multiplayer-ai-chat-slice/01-DEVIATIONS.md:25-42] [VERIFIED: apps/desktop/src/main/index.ts:414-433,1750-1754,1835-1868] [VERIFIED: apps/desktop/src/main/pidfile.ts:73-100] `looksLikeDaemon`
<!-- DATA_0vnp4vl5_END -->

<!-- DATA_akjkngt5_START -->
| Boundary | Implementation and regression target |
|---|---|
| Socket | Both endpoints choose the literal `"\\\\.\\pipe\\ocw-runtime"` on Windows or `"runtime.sock"` on Unix. The listener unlinks before binding on Unix, applies `0o600` after listen and sends parsed requests straight to `this.handler(req, controller.signal)`. Serialize singleton ownership first. Require an owner-only parent and socket, safe stale cleanup and a bounded location. Use an installation-specific Windows pipe name, restrict creation and access to the correct logon SID, refuse remote access and test a second account. Verify the actual descriptor on Windows. [VERIFIED: apps/local-runtime/src/control-socket.ts:162-198,223-239] [VERIFIED: apps/desktop/src/main/control-client.ts:25-53] [CITED: [Windows named pipe security](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)] |
| Authentication | Use the existing challenge, digest, deadline and constant-time verification pattern with independent control keys and domain separation. Authenticate server and client before privileged data or effects, bind the version, install, generation, role, direction, nonce, ID and request or reply bytes. Consume challenges once and bound concurrent requests, frames, timeouts and failures. Replace duplicate control types with shared strict boundary schemas. Require exact reply IDs. Rotate on reset and reject stale generations without a legacy plaintext fallback. [VERIFIED: packages/contracts/src/folder-channel.ts:10-49] `createHmac("sha256", key)`, `timingSafeEqual` [VERIFIED: apps/desktop/src/main/control-client.ts:7-21,50-68] `msg.id !== undefined && msg.id !== id` |
| Least privilege | Protect every management action including `"status"`, `"reloadConfig"`, `"appUpdateHold"` and `"shutdown"`. Update the headless CLI client and doctor with the same contract and an independently protected service credential. Keep `"browserCall"`, `"sessionToolCall"` and `"workspaceToolCall"` limited to their current session and grant. Prove a shim cannot invoke management and a shell credential cannot impersonate a tool. Keep legacy shims only on their scoped path. [VERIFIED: apps/local-runtime/src/control-socket.ts:13-40,57-88,108-157] [VERIFIED: apps/local-runtime/src/cli.ts:123-156,251-313,423-504] `controlRequest` |
| Bootstrap | Use the device identity project’s protected storage and bounded inherited handoff. Today `child.stdio[3]` feeds `folderChannel(pipe, token)` and `env.OCW_DEVICE_TOKEN` carries the device token. Coordinate removal in 08-16. Generate an independent per-install control secret and independent launch-scoped folder secret. Keep all secrets out of arguments, env, descendants, renderer and disk plaintext. If storage is locked, show recovery without forgetting the identity or spawning a competing daemon. [VERIFIED: apps/desktop/src/main/index.ts:319-345] [VERIFIED: apps/desktop/src/main/daemon-launch.ts:83-96] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-16-PLAN.md:83-112] |
| Lifecycle | Authenticate and match the surviving instance, version, device, generation and ownership before re-adopting. A failed status call is inconclusive. Separate a supervised survivor from an external daemon. A shell restart must preserve the daemon PID and current turn. Explicit Stop and a confirmed idle install perform graceful shutdown. Require proof of instance ownership before any group signal. Reattach monitoring and backoff after adoption. Verify no duplicate process, abandoned child or stale pidfile. [VERIFIED: apps/desktop/src/main/index.ts:414-433,709-715,1784-1801] `externalDaemon = true` [VERIFIED: apps/desktop/src/main/supervisor.ts:103-157,162-218] `requestStop` |
| Status | Continue deriving the tray, onboarding and workspace view from one authenticated report. Distinguish `"running"` from `"external"`, clear stale connected state on failed authentication and avoid showing locked storage as a fresh installation. [VERIFIED: apps/desktop/src/main/index.ts:401-412,437-461] `Channels.statusChanged` [VERIFIED: apps/desktop/src/shared/status.ts:4-14] |
| Folder pipe | Descriptor 3 is an inherited anonymous channel. A newly launched shell cannot simply assume its old endpoint. Design a separately authenticated local rebind under a new ADR or disable sensitive folder actions until a safe idle supervised relaunch restores the pipe. Retire old outstanding requests, preserve recovery receipts and recheck native consent. Never move folder authority onto generic control. [VERIFIED: packages/contracts/src/folder-channel.ts:1-8] `FD 3 is an anonymous duplex pipe` [VERIFIED: apps/desktop/src/main/index.ts:1111-1130] `channel === folderPipe` [VERIFIED: docs/adr/0072-local-folders.md:41-47] |
<!-- DATA_akjkngt5_END -->

<!-- DATA_kea4pdid_START -->
**Sleep is a connection transition.** Connect Electron `suspend` and `resume` to idempotent authenticated daemon signals. Pause reconnect attempts on suspend, preserve adapters, held checkouts, inventory, pending approvals, receipts and event buffers. On wake invalidate the old socket once and initiate one fresh authenticated negotiation even if the old socket appears open. Handle delayed events, unchanged network, network switches, wake without a suspend signal and sleep without main present. Do not call daemon `stop()` for sleep. It runs `r.stopAll()` and `this.sessions.clear()`. [CITED: [Electron powerMonitor](https://www.electronjs.org/docs/latest/api/power-monitor)] [VERIFIED: apps/local-runtime/src/daemon.ts:1315-1340,1592-1606] `sessions: [...this.sessions.keys()]`
<!-- DATA_kea4pdid_END -->

<!-- DATA_9w1ql9p1_START -->
**Timing and precedence.** The daemon heartbeat defaults to `15_000` ms. The server tests `IDLE_TIMEOUT_MS = 60_000` on a `15_000` ms interval. Detach starts a separate grace period of `10_000` ms by default. Test short and long sleep separately with a fake clock, then the actual machine. For a positive suspend notification, negotiate an ordered current-link parking action if immediate offline visibility is required. Keep the ordinary disconnect grace path for abrupt loss. Never let a late timer park a replacement connection. [VERIFIED: apps/local-runtime/src/device-link.ts:285-305] [VERIFIED: apps/api/src/modules/device/link.ts:21-22,149-154] [VERIFIED: apps/api/src/modules/device/hub.ts:483-483,965-980,1501-1528] `lt(devices.lastSeenAt, disconnectedAt.toISOString())`
<!-- DATA_9w1ql9p1_END -->

<!-- DATA_r77cqat0_START -->
**Reconciliation.** A known live session previously `"host_offline"` returns to `"waiting_approval"`, `"running"` or `"idle"` as appropriate. Missing inventory and a confirmed missing session differ. The latter can requeue an unstarted dispatch and fail a lost running turn after process death. A revoked device and a lost private service have distinct terminal rules. Never fake inventory to suppress these cases. Keep ADR-0076's `drain: 1` and `drain.ack` exclusive to negotiated graceful shutdown. [VERIFIED: apps/api/src/modules/work-session/service.ts:2131-2207,2263-2290] `this.failInFlight(tx, s, "The device restarted")` [VERIFIED: docs/adr/0076-device-link-ordered-shutdown.md:16-34] [VERIFIED: apps/api/src/workzone.int.test.ts:606-628] `a restarted daemon re-attaches with resume`
<!-- DATA_r77cqat0_END -->

### DESK-04 · Establish trust before an installed update

<!-- DATA_92xcjmi0_START -->
**Storage.** `this.file = join(userDataDir, "desktop.json")` stores `encryptedToken`. A failed decrypt and an unpaired device both return `null` from the accessor. Use ciphertext presence, backend state and successful decryption as three separate checks. Preserve locked ciphertext during recovery. Refuse Linux `basic_text` even if `safeStorage.isEncryptionAvailable()` reports success. Qualify Keychain, Windows DPAPI and an actual Linux secret service or wallet after restart under the same signing identity and across a publisher transition. Reject corrupt ciphertext, forced weak backends and unavailable storage. Test revocation without reusing old credentials. A Windows same-user process is outside DPAPI's isolation guarantee. [VERIFIED: apps/desktop/src/main/config-store.ts:25-34,50-55,86-134] [VERIFIED: apps/desktop/src/main/index.ts:1774-1776] [CITED: [Pinned Electron safeStorage](https://github.com/electron/electron/blob/v44.4.5/docs/api/safe-storage.md)] [CITED: [Current safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)]
<!-- DATA_92xcjmi0_END -->

**Build sequence**

<!-- DATA_hwtlz8iq_START -->
1. **Decouple executables.** The packaged daemon still resolves `command: node ?? ctx.execPath`, sets `env.ELECTRON_RUN_AS_NODE = "1"` and runs outside the archive. The detached Mac swap and two package verifiers also use this mode. Ship a pinned, checksum-verified, target-native standalone Node runtime with license evidence. Prefer the project pin `24.22.1`. Change the launch, swap, installed checks and child paths together. Keep the swap runner alive and independent of paths being renamed. Verify the browser child, folder helper and adapter subprocesses with no system Node. Strip injected Node options, inspectors and inherited secrets. [VERIFIED: .nvmrc:1-1] [VERIFIED: apps/desktop/src/main/daemon-launch.ts:28-40,43-58,83-96] [VERIFIED: apps/desktop/src/main/mac-update.ts:389-409] [VERIFIED: apps/desktop/scripts/after-pack.cjs:6-22] `const dest = join(resources, "daemon")` [VERIFIED: apps/desktop/scripts/check-package.mjs:23-65] [VERIFIED: apps/desktop/scripts/check-update-manifest.mjs:275-289] `ELECTRON_RUN_AS_NODE: "1"` [VERIFIED: apps/local-runtime/src/browser/child.ts:63-63,141-141] [VERIFIED: apps/local-runtime/src/local-folders/manifest.ts:36-48] [VERIFIED: apps/local-runtime/src/codex/codex-runtime.ts:249-251]
2. **Protect executable and archive.** Before outer signing, disable the Electron Node entry point, environment options and inspector switches. Require the packaged archive, enable embedded integrity where supported on macOS and Windows and verify readback on each shipped binary. Test a modified archive and separately protect executable resources outside it. Retain `contextIsolation: true`, `sandbox: true` and `nodeIntegration: false` in all windows. Inspect the packaged preferences and exercise forbidden actions. [VERIFIED: apps/desktop/electron-builder.yml:10-27] `asar: true` [VERIFIED: apps/desktop/src/main/security.ts:19-34] [CITED: [Electron fuses](https://www.electronjs.org/docs/latest/tutorial/fuses)] [CITED: [ASAR integrity](https://www.electronjs.org/docs/latest/tutorial/asar-integrity)]
3. **macOS arm64.** Release builds must replace `identity: "-"` and `hardenedRuntime: false`. Sign all nested executables inside out, timestamp with Developer ID, allow only tested JIT and microphone entitlements including `com.apple.security.device.audio-input` where needed. Sign `"ocw-folders"` with its final identity **before** calculating its daemon digest. Preserve `'/Contents/Resources/daemon/ocw-folders$'` from a second signing pass only after verifying the first. Verify every nested object, then the final application. Notarize and staple the app before producing the final update ZIP. Sign, notarize and staple the distribution DMG separately. Check tickets, Gatekeeper and actual quarantined first launch, including dictation consent. [VERIFIED: apps/desktop/electron-builder.yml:36-59] [VERIFIED: apps/local-runtime/scripts/build-folders.mjs:9-39] `"--timestamp=none"` [CITED: [Apple notarization workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)] [CITED: [Apple troubleshooting](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)] [CITED: [Hardened runtime](https://developer.apple.com/documentation/xcode/configuring-the-hardened-runtime)]
4. **Windows x64.** Sign nested binaries, app, uninstaller and NSIS installer with the approved Authenticode identity and trusted timestamp. Check signed bytes, chain and expected publisher. Replace `verifyUpdateCodeSignature: false` and invert the manifest validator's current rejection of `"publisherName" in doc` for signed Windows builds. Keep `perMachine: false`. Test a validly signed wrong publisher and an unsigned artifact. [VERIFIED: apps/desktop/electron-builder.yml:63-74] [VERIFIED: apps/desktop/scripts/check-update-manifest.mjs:172-184] [CITED: [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)]
5. **Linux x64 and feed integrity.** Keep `new AppImageUpdater()` only in a writable AppImage and `new NsisUpdater()` only on Windows. Keep the checked Mac updater and manual releases for `"deb"`, read-only destinations and disk images. Preserve canonical GitHub releases, stable-only, downgrade refusal and test overrides only when unpackaged. Propose a superseding ADR for independently signed version, target, filename, size and digest metadata on all platforms, including Linux manual packages. Pin the verification key outside the mutable feed. Define rotation and emergency revocation. Recheck final bytes on fresh, resumed, differential and cache-hit paths immediately before install. Separate the signing principal from feed-write authority. [VERIFIED: apps/desktop/src/main/platform-updater.ts:58-83,96-134] `updater.allowDowngrade = false` [VERIFIED: docs/adr/0046-desktop-app-self-update.md:50-71,86-118,151-165,191-209] [VERIFIED: apps/desktop/scripts/check-update-manifest.mjs:151-164] `entry.sha512 !== digest`
6. **Installer and continuity.** Replace quarantine removal with publisher and Gatekeeper validation. Bind the Mac update to the approved Team ID, `appId: dev.ocw.desktop` and expected version before swap. Keep rollback, confirmed idle hold and quit-only installation. Exercise interrupted download, invalid signature, busy daemon, restart, failed rename, unwritable target, wrong version and restored old installation. Check no turn is cut, no duplicate PID is created and reinstall retains profile, pairing and controls. [VERIFIED: apps/desktop/electron-builder.yml:10-10] [VERIFIED: apps/desktop/src/main/mac-update.ts:214-249] `"com.apple.quarantine"` [VERIFIED: apps/desktop/src/main/mac-swap.ts:3-5,183-190] [VERIFIED: apps/desktop/src/main/app-update.ts:358-375,434-446,516-516] `updater.install(true, restart)`
7. **Real upgrade gate.** Run an installed predecessor to installed successor on disposable native machines. Record versions, OS, architecture, publisher, feed revision, digests, verification, install, restart, identity continuity and rollback results without keys or private paths. Exercise the first transition from ad hoc signing separately. An earlier client cannot enforce trust rules added in its successor. Require a signed-to-signed run for the ongoing guarantee. Keep unsigned PR artifacts and test identities separate from protected tag jobs. A packaged production client must never accept a loopback override. The existing smoke says `The test mode never installs.` [VERIFIED: apps/desktop/e2e/update.e2e.ts:1-8] [VERIFIED: .github/workflows/release.yml:106-108,139-172] `OCW_RELEASE_BUILD` [VERIFIED: docs/adr/0046-desktop-app-self-update.md:191-209]
<!-- DATA_hwtlz8iq_END -->

### Runtime terms and release evidence

<!-- DATA_wxvmwjop_START -->
The project records a distribution exception for the SDK, excludes vendor CLI binaries from the bundle and separately records provider-account risks. Review each independently. Require the actual product, intended distribution, operator, account owner, provider terms revision, permitted authentication and approval evidence for each live test. A successful fixture, sign-in or API call cannot establish contractual eligibility. Preserve existing restrictions until reviewed. [VERIFIED: docs/adr/0034-public-releases-and-bundled-claude-agent-sdk.md:16-22,33-36] [VERIFIED: apps/desktop/scripts/build.mjs:85-115] [VERIFIED: docs/adr/0057-model-proxy-for-the-account-pool.md:329-347] [VERIFIED: docs/adr/0012-full-access-mode-and-shared-devices.md:53-59]
<!-- DATA_wxvmwjop_END -->

<!-- DATA_j91jpcu5_START -->
- Anthropic distinguishes authorized use of the unmodified CLI under each person's own account from SDK integrations offering consumer credentials. Obtain applicable prior approval for any restricted integration. Do not infer pooling or redistribution rights from an SDK package or a local login. [CITED: [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)] [CITED: [Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview)]
- Keep Codex sign-in bound to its authorized user and approved client flow. Validate the applicable consumer or business agreement and provider approval independently for shared or mediated use. Treat eligibility of existing account-pool routes as unresolved for release evidence. [CITED: [Codex app-server sign-in](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)] [CITED: [Terms of use](https://openai.com/policies/terms-of-use/)] [CITED: [Services agreement](https://openai.com/policies/services-agreement/)]
<!-- DATA_j91jpcu5_END -->

## Don't Hand-Roll

<!-- DATA_97q26a23_START -->
| Problem | Reuse | Rejection criterion |
|---|---|---|
| Permission synthesis | `minMode`, current policy and runtime catalog | A second rank table or a model-selected bypass. [VERIFIED: packages/contracts/src/session-events.ts:24-43] |
| Git discovery and lock lifetime | Native Git porcelain plus OS ownership primitives | Parsing human CLI text or relying on a stale lockfile. [CITED: [Git worktree porcelain](https://git-scm.com/docs/git-worktree)] [VERIFIED: apps/local-runtime/src/local-folders/locks.ts:89-104] |
| Authentication and secrets | Existing challenge framing, platform crypto and protected stores | Reusing a device, folder or tool credential for control. [VERIFIED: packages/contracts/src/folder-channel.ts:10-49] [CITED: [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)] |
| Update engine | Current platform factory, native signing and installer verification | A second updater, unrestricted feed or listening port. [VERIFIED: docs/adr/0046-desktop-app-self-update.md:50-71,86-118] |
<!-- DATA_97q26a23_END -->

## Runtime State Inventory

<!-- DATA_w244zv4e_START -->
| Category | State and migration action |
|---|---|
| Stored data | Preserve `"desktop.json"` ciphertext, install identity and device registration. Migrate successfully decrypted records atomically with a rollback path. If adding durable base fields, use an additive tenant-safe migration. Keep legacy history unknown. Never silently delete old linked trees or reinterpret an existing base. [VERIFIED: apps/desktop/src/main/config-store.ts:25-55,86-134] [VERIFIED: packages/db/src/schema/app.ts:2235-2249] [VERIFIED: apps/local-runtime/src/git.ts:10-12,240-265] `".ocw-worktrees"` |
| Live service config | Inventory production feed ownership, signing policy, trusted client origins and actual provider approvals before rollout. No live inspection in this pass. Update protected deployment configuration separately from code. [VERIFIED: .github/workflows/release.yml:139-172] [VERIFIED: apps/api/src/modules/identity/auth.ts:94-99] `trustedOrigins` |
| OS-registered state | Preserve bundle ID, per-user install, OS storage access, shortcuts, tray and service boundaries. Check existing devices on upgrade. No host registration was modified or inventoried beyond repository definitions. [VERIFIED: apps/desktop/electron-builder.yml:10-11,63-85] `syncDesktopName: true` [VERIFIED: apps/desktop/src/main/config-store.ts:33-35] `quickChatShortcut` |
| Secrets and environment | Coordinate removal of `OCW_DEVICE_TOKEN` from desktop inheritance with Phase 8. Retain the independent headless service bootstrap. Introduce control generation rotation, protect release keys and keep test feeds unavailable to packaged clients. No real credentials inspected. [VERIFIED: apps/desktop/src/main/daemon-launch.ts:43-58,83-96] [VERIFIED: apps/desktop/src/main/platform-updater.ts:58-65] `OCW_DESKTOP_UPDATE_FEED` |
| Build artifacts | Rebuild renderer, native helpers, standalone runtime, daemon manifest, signed packages, blockmaps and manifests in dependency order. Discard unverified cached updates and preserve the previous trusted install during a failed swap. [VERIFIED: apps/desktop/scripts/check-update-manifest.mjs:151-169,247-289] `.blockmap` [VERIFIED: apps/desktop/scripts/after-pack.cjs:6-22] |
<!-- DATA_w244zv4e_END -->

## Common Pitfalls

<!-- DATA_6kdkxv5u_START -->
| Failure signal | Cause | Required prevention |
|---|---|---|
| Reopened diff looks clean after the branch moved | A fresh HEAD or the parent checkout replaced the true start | Persist original admission and request the bound tree only. [VERIFIED: apps/local-runtime/src/daemon.ts:3023-3067] `cwd = project.path` |
| Two turns run on a shared root | Different session keys bypass per-session ordering | Instrument first mutation and child launch across two processes. Only one may cross either boundary. [VERIFIED: apps/local-runtime/src/daemon.ts:1988-2006,2782-2799] `this.sessions.has(cmd.sessionId)` |
| Login succeeds but quick chat leaks on host change | The old window or request outlives its authenticated context | Recheck sender, navigation generation and viewer after awaits. [VERIFIED: apps/desktop/src/main/index.ts:1086-1129] `navigation === folderNavigation` |
| A short sleep never appears offline | The link reconnects inside disconnect grace | Add a positive park path on the authenticated current link and exercise fallback deadlines separately. [VERIFIED: apps/api/src/modules/device/hub.ts:965-980,1501-1528] |
| A signed installer passes while its daemon fails | Helper bytes changed after hashing or the Node fuse disabled a required entry point | Verify the installed package, each executable and a live detached restart. [VERIFIED: apps/desktop/electron-builder.yml:48-53] [VERIFIED: apps/desktop/src/main/daemon-launch.ts:28-40,89-89] |
| CI passes after host policy changed | The Linux job changes kernel policy before its unpackaged smoke | Require a separate unmodified native host run. Test Chromium, Codex and private-folder isolation independently. Never prescribe weakening the host as a product fix. [VERIFIED: .github/workflows/release.yml:158-172] `Allow Chromium's sandbox` |
<!-- DATA_6kdkxv5u_END -->

## Code Examples

<!-- DATA_bgoxdmzr_START -->
The first excerpt is the current patch containment assertion. Extend it to a session with a later commit and a detached shell. Check both the fixed base and the selected live tree. [VERIFIED: apps/local-runtime/src/git.test.ts:63-70]
<!-- DATA_bgoxdmzr_END -->

<!-- DATA_zxhwec46_START -->
~~~typescript
const { patch, truncated } = await unifiedPatch(repo);
expect(truncated).toBe(false);
expect(patch).toContain("diff --git a/a.txt b/a.txt");
expect(patch).toContain("+TWO");
expect(patch).toContain("b/new.ts");
expect(patch).not.toContain(repo);
~~~
<!-- DATA_zxhwec46_END -->

<!-- DATA_08j13uqj_START -->
The second excerpt is the existing client success assertion. Keep it **after** mutual authentication. Update its test fixture to require a valid reply proof. A response with only a matching ID must fail. [VERIFIED: apps/desktop/src/main/control-client.test.ts:37-50]
<!-- DATA_08j13uqj_END -->

<!-- DATA_q4481ue4_START -->
~~~typescript
await expect(controlRequest(sock, { cmd: "status" })).resolves.toEqual({
  paired: true,
  connected: false,
});
~~~
<!-- DATA_q4481ue4_END -->

## State of the Art

<!-- DATA_gc3cn53t_START -->
| Earlier baseline | Binding evidence | Planning consequence |
|---|---|---|
| MVP 0 shell-stopped child | Phase 1 `D-5` and current startup [VERIFIED: .planning/phases/01-mvp-0-multiplayer-ai-chat-slice/01-DEVIATIONS.md:25-42] [VERIFIED: apps/desktop/src/main/index.ts:414-433] | Qualify re-adoption and shell restart independently from daemon restart. |
| Original bypass ban | Accepted ADR-0012 and shipped `"fullAccess"` [VERIFIED: docs/adr/0012-full-access-mode-and-shared-devices.md:3-5,24-43] [VERIFIED: packages/contracts/src/session-events.ts:24-43] | Reconcile the requirement and verify every gate. |
| Phase 7 download evidence | ADR-0046 `ASVS 10.3.1` deviation and CI-only test [VERIFIED: docs/adr/0046-desktop-app-self-update.md:151-165,191-209] | Close only with publisher checks and installed upgrade receipts. |
| Graceful shutdown | ADR-0076 `drain.ack` [VERIFIED: docs/adr/0076-device-link-ordered-shutdown.md:16-34] | Preserve commit ordering. Power management must not imply deliberate shutdown. |
<!-- DATA_gc3cn53t_END -->

## Assumptions Log

| ID | Claim | Section | Risk and evidence required |
|---|---|---|---|
| A1 | [ASSUMED] A secure custom local scheme and scoped main-process transport will preserve all required authentication, WebSocket and embedded-viewer behavior. | DESK-01 | Cross-site cookie, CSRF or parent policy failure. Require packaged proof and explicit architecture acceptance before treating it as locked. |

## Open Questions (RESOLVED)

### Planning decisions

The choices below set the order of implementation and the evidence each owner must provide.
They do not qualify a release.

1. [09-04](09-04-PLAN.md) owns physical checkout exclusion and refusal on unsupported
   volumes. [09-06](09-06-PLAN.md) must prove the bundled application origin with an
   isolated package before [09-26](09-26-PLAN.md) changes the default. This is the
   test for A1. An incompatible sign-in or viewer blocks that change.
   [09-10](09-10-PLAN.md) owns the standalone runner and [09-18](09-18-PLAN.md)
   owns authenticated local control, lifecycle and rebind. Record the decisions with their
   implementations. Preserve approved decisions until an explicit successor replaces one.
2. [09-30](09-30-PLAN.md) sets the release trust boundary. The release owner selects the
   approved signer, isolated runners, predecessor and permitted provider accounts.
   [09-37](09-37-PLAN.md) must identify missing targets separately. A simulated account,
   a development shell or a successful compiler run cannot establish release compatibility.
3. [09-27](09-27-PLAN.md) and [09-28](09-28-PLAN.md) park on an authenticated current
   connection when suspension can be reported. If the device sleeps before delivery,
   the server detects loss by timeout. Record both timings and reject an old connection's
   late report after reconnect.

### Questions considered during research

<!-- DATA_2s6tc775_START -->
1. **Standards for new authority.** Record accepted decisions for checkout lock ownership and unsupported volumes, the desktop application origin, the local control lifecycle and folder rebind, the standalone runner, and the signing trust root. Keep each decision with its owning implementation and supersede only affected ADR clauses. Preserve the current project limits by default. [VERIFIED: AGENTS.md:104-114] [VERIFIED: docs/adr/0046-desktop-app-self-update.md:191-194] `Deferred:`
2. **Real release and qualification.** Which approved publisher, signing boundary, protected runners, predecessor and approved account classes will produce the evidence? Leave these as owner gates. No credentials were read or requested. Do not represent an unrun native, provider or upgrade gate as a pass. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:78-88] `Keep signing and release claims open until tested.`
3. **Short sleep.** Target an immediate current-link park on positive suspend plus timeout recovery after abrupt loss. Record the observed delay and expected behavior when the host sleeps before delivery. Do not promise a server observation instant while the network is unavailable. [VERIFIED: .planning/ROADMAP.md:3177-3177] `host_offline` [VERIFIED: apps/api/src/modules/device/hub.ts:965-980]
<!-- DATA_2s6tc775_END -->

## Environment Availability

<!-- DATA_oxephe00_START -->
| Dependency | Observation in this pass | Fallback and limit |
|---|---|---|
| Local toolchain | `Darwin arm64`, `v24.22.1`, `12.8.1` and Git `2.54.0`. Installed Electron manifest `44.4.5`. [VERIFIED: uname -sm, node --version, pnpm --version, git --version and installed Electron manifest probes] | Source and version evidence only. No build or GUI execution. |
| Apple tools | `codesign`, `spctl`, `xcrun`, `stapler` and `notarytool` resolved. [VERIFIED: command -v and xcrun --find probes] | Tool discovery permits planning. Actual Developer ID, tickets, Keychain, consent, sleep and installation remain open. |
| Runtime CLIs and Linux | `codex` and `claude` resolved by command lookup. The Mac PATH probe did not resolve `bwrap`. [VERIFIED: command -v probes on Darwin arm64] | Use offline fixtures, then prove the actual versions, shell environment and restricted modes on eligible hosts. No credentials, provider calls or Linux claims. |
| Native release targets | Matrix declares `macOS arm64`, `Windows x64` and `Linux x64`. Native jobs, updates and live services were outside this research run. [VERIFIED: .github/workflows/release.yml:105-109] | Windows ACLs, DPAPI, NSIS, Linux keyrings, AppImage and true power behavior require actual targets. A Mac probe cannot replace them. |
| Private folders | ADR-0072 records a Mac APFS run and partial Linux arm64 guest evidence. Windows is `No capability.` [VERIFIED: docs/adr/0072-local-folders.md:23-33] | Preserve explicit feature refusal wherever qualification fails. Test ordinary Work Zone separately. |
<!-- DATA_oxephe00_END -->

## Validation Architecture

### Test Framework

<!-- DATA_1aceg2et_START -->
Use `"vitest": "5.0.2"` with `"unit"`, `"integration"` and `"web"` from the root config. Integration uses `fileParallelism: false`. Electron uses `"@playwright/test": "1.64.1"` with `workers: 1` and `trace: "off", screenshot: "off", video: "off"`. Keep isolated homes, synthetic fixtures and private evidence. The commands below are planning selections, unexecuted here. Measure the first focused runs against the shared 30-second feedback target. [VERIFIED: vitest.config.ts:6-41] [VERIFIED: apps/desktop/package.json:22-37] [VERIFIED: apps/desktop/e2e/playwright.config.ts:4-16] [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md:18-24]
<!-- DATA_1aceg2et_END -->

### Phase Requirements → Test Map

<!-- DATA_ybul1p03_START -->
| Requirement | Existing quick command from repository root | Missing assertion or native gate |
|---|---|---|
| RUNTIME-05 | `pnpm exec vitest run --project unit apps/local-runtime/src/codex/mode-policy.test.ts apps/local-runtime/src/claude/claude-runtime.test.ts` [VERIFIED: apps/local-runtime/src/codex/mode-policy.test.ts:11-11] [VERIFIED: apps/local-runtime/src/claude/claude-runtime.test.ts:203-203] | Extend captured options across every cap, downgrade, opt-out, taint and reconnect. Separately qualify legal, approved real CLI behavior. |
| RUNTIME-08 | `pnpm exec vitest run --project unit apps/local-runtime/src/git.test.ts apps/local-runtime/src/diff-frame.test.ts` [VERIFIED: apps/local-runtime/src/git.test.ts:38-88] [VERIFIED: apps/local-runtime/src/diff-frame.test.ts:32-32] | Pin base and preserve changing HEAD across restart. Test legacy, unborn, linked and path containment projections. |
| RUNTIME-10 | `pnpm exec vitest run --project web apps/web/components/work-zone/new-session/surfaces.test.tsx` [VERIFIED: apps/web/components/work-zone/new-session/surfaces.test.tsx:109-109,168-178] | Add process races and offer confirmation to the daemon and API tests. Prove exactly one writer and a genuinely independent second tree. |
| DESK-01 | `pnpm exec vitest run --project unit apps/desktop/src/main/mini-app-security.test.ts apps/desktop/src/main/quick-chat-window.test.ts apps/desktop/src/shared/ipc.test.ts` [VERIFIED: apps/desktop/src/main/mini-app-security.test.ts:49-49] [VERIFIED: apps/desktop/src/main/quick-chat-window.test.ts:14-14] [VERIFIED: apps/desktop/src/shared/ipc.test.ts:24-24] | Add packaged route and resource network accounting across every window. Test blocked remote HTML, session switch, preview and offline recovery. |
| DESK-02 | `pnpm exec vitest run --project unit apps/desktop/src/main/control-client.test.ts apps/desktop/src/main/supervisor.test.ts apps/desktop/src/main/pidfile.test.ts` [VERIFIED: apps/desktop/src/main/control-client.test.ts:37-72] [VERIFIED: apps/desktop/src/main/supervisor.test.ts:62-62] [VERIFIED: apps/desktop/src/main/pidfile.test.ts:29-29] | Add real local transport tests on each platform. Reject wrong proof, stale generation, omitted reply ID, invalid role, wrong account and replays before effects. Test adoption and explicit stop. |
| DESK-04 | `pnpm exec vitest run --project unit apps/desktop/src/main/config-store.test.ts apps/desktop/src/main/platform-updater.test.ts apps/desktop/src/main/app-update.test.ts` [VERIFIED: apps/desktop/src/main/config-store.test.ts:20-20] [VERIFIED: apps/desktop/src/main/platform-updater.test.ts:61-61] [VERIFIED: apps/desktop/src/main/app-update.test.ts:141-141] | Add signed artifact checks, strong and locked storage, fuse readback and installed upgrade with recoverable failure. Keep a separate manual deb result. |
| DESK-05 | `pnpm exec vitest run --project unit apps/local-runtime/src/device-link.test.ts` [VERIFIED: apps/local-runtime/src/device-link.test.ts:106-106] | Add deterministic power and current-link tests. Real sleep with one live turn, queued follow-up and pending approval must retain one PID and one execution per intent. |
<!-- DATA_ybul1p03_END -->

### Sampling Rate

<!-- DATA_ddolbwn0_START -->
- **Every task** — Start with the failing regression above, run it again after the change and record skipped cases. Keep the cross-adapter, compatibility inventory and daemon suite together at the wave boundary. [VERIFIED: apps/local-runtime/src/daemon.test.ts:519-519] [VERIFIED: apps/local-runtime/src/codex/codex-runtime.test.ts:271-271] [VERIFIED: packages/contracts/src/runtime-controls/inventory-doc.test.ts:20-20] [VERIFIED: apps/api/src/modules/work-session/inventory-parity.test.ts:126-126]
<!-- DATA_ddolbwn0_END -->

<!-- DATA_bxkuis4q_START -->
~~~sh
pnpm exec vitest run --project unit apps/local-runtime/src/daemon.test.ts apps/local-runtime/src/codex/codex-runtime.test.ts packages/contracts/src/runtime-controls/inventory-doc.test.ts apps/api/src/modules/work-session/inventory-parity.test.ts
pnpm exec vitest run --project unit apps/desktop/src/main apps/desktop/src/shared apps/local-runtime/src/cli.test.ts apps/local-runtime/src/doctor.test.ts
~~~
<!-- DATA_bxkuis4q_END -->

<!-- DATA_aeoxmzgl_START -->
- **Every protocol, session or identity wave** — Use the Phase 8 serial integration baseline and the added tests on disposable services, including real tenant-role refusals. Recheck a queued author, bot restrictions, steering, private folder reconnect, ordered shutdown, stale replies and duplicate receipts. [VERIFIED: .planning/phases/08-device-trust-protocol-and-work-zone-permissions/08-VALIDATION.md:20-24] [VERIFIED: apps/api/src/modules/work-session/turn-mode.int.test.ts:193-193] [VERIFIED: apps/api/src/modules/work-session/bot-dispatch.int.test.ts:356-356] [VERIFIED: apps/api/src/modules/agent-channel/work-session-taint.int.test.ts:434-434] [VERIFIED: apps/api/src/modules/device/drain.int.test.ts:68-68] [VERIFIED: apps/api/src/modules/work-session/usage-receipts.int.test.ts:12-12]
<!-- DATA_aeoxmzgl_END -->

<!-- DATA_xcse912j_START -->
~~~sh
pnpm exec vitest run --project integration device-link-auth.int.test.ts modules/device/pairing.int.test.ts workzone.int.test.ts authz.int.test.ts modules/work-session/access.int.test.ts modules/device/drain.int.test.ts modules/device/compatibility.int.test.ts
pnpm exec vitest run --project integration modules/work-session/turn-mode.int.test.ts modules/work-session/bot-dispatch.int.test.ts modules/agent-channel/work-session-taint.int.test.ts modules/work-session/start.int.test.ts modules/work-session/steer.int.test.ts modules/work-session/folder-reconnect.int.test.ts modules/work-session/usage-receipts.int.test.ts
~~~
<!-- DATA_xcse912j_END -->

<!-- DATA_c2koqf0q_START -->
- **Desktop and release waves** — In an isolated locked harness run `pnpm --filter @ocw/desktop test:smoke` and separately the CI-only `pnpm --filter @ocw/desktop test:update`. Both rebuild. On the relevant runner use `pnpm --filter @ocw/desktop package`, `node apps/desktop/scripts/check-package.mjs` and `node apps/desktop/scripts/check-update-manifest.mjs`. For a protected release use the workflow's `--version "${TAG#v}" --release-build` checks and the new installed predecessor gate. Never publish, sign or contact production from ordinary verification. [VERIFIED: apps/desktop/package.json:11-24] [VERIFIED: apps/desktop/e2e/playwright.config.ts:4-5] [VERIFIED: .github/workflows/release.yml:133-172] [VERIFIED: apps/desktop/e2e/update.e2e.ts:1-8]
- **Combined gate** — Run `pnpm verify` before any commit, recheck cross-client and packaged journeys on the combined revision, preserve a receipt per native OS with failures and skips, then perform phase verification. Require separate release evidence for all mandatory native gates. [VERIFIED: package.json:17-25] `"verify": "pnpm lint && pnpm guard && pnpm typecheck && pnpm test"` [VERIFIED: AGENTS.md:91-103,141-161]
<!-- DATA_c2koqf0q_END -->

### Wave 0 Gaps

<!-- DATA_gmg2m977_START -->
- [ ] Capture the Phase 8 capability and identity contract, stale and current peer fixtures and exact CLI floors. Freeze the old behavior before changing contracts.
- [ ] Provide shared disposable Git fixtures, process barriers and descendant checks for aliases, collisions, failure cleanup and handoff.
- [ ] Add real local-control peers, storage backend doubles and deterministic clock, generation, suspend and resume injection.
- [ ] Build the packaged navigation and installation harnesses with independent OS accounts. Record all remote document attempts, negative publisher checks, controlled interrupted upgrades and protected migration outcomes.
- [ ] Reserve native platform and provider qualification with an authorized owner. Keep the signed release chain, true OS keyrings, kernel behavior and real sleep explicit. [VERIFIED: .planning/research/DELIVERY-QUEUE.md:78-88]
<!-- DATA_gmg2m977_END -->

## Security Domain

### Applicable ASVS Categories

<!-- DATA_mxqi4s1h_START -->
Use the project's ASVS 4 numbering for traceability with ADR-0046. `"security_enforcement": true`, `"security_asvs_level": 1` and `"security_block_on": "high"` apply. Treat this as a verification map. Passing listed checks alone cannot certify the product. [VERIFIED: .planning/config.json:20-24,47-49] [VERIFIED: docs/adr/0046-desktop-app-self-update.md:151-165] `ASVS 10.3.1` [CITED: [OWASP ASVS 4.0.3](https://github.com/OWASP/ASVS/blob/master/4.0/docs_en/OWASP%20Application%20Security%20Verification%20Standard%204.0.3-en.flat.json)]
<!-- DATA_mxqi4s1h_END -->

<!-- DATA_yd0fdvu1_START -->
| Applicable controls | STRIDE exposure | Required negative evidence |
|---|---|---|
| V2 Authentication, V3 Session Management | Spoofing and replay | Reject old control generations, forged replies, unapproved adoption and cross-workspace sessions. [VERIFIED: packages/contracts/src/folder-channel.ts:10-49] |
| V4 Access Control | Elevation of privilege | Deny an author who lost access, stale adapter grants and wrong-device or cross-tenant diff responses. [VERIFIED: apps/api/src/modules/work-session/controls.ts:157-185] |
| V5 Validation, V12 Files and Resources | Tampering and denial of service | Reject unsafe paths, unsupported volumes, invalid IPC, excess payloads and concurrent writers. [VERIFIED: apps/local-runtime/src/diff-frame.ts:46-60] [VERIFIED: apps/desktop/src/shared/ipc.test.ts:24-24] |
| V6 Stored Cryptography, V8 Data Protection | Disclosure | Refuse weak storage. Keep key material, paths and private contents out of process arguments, logs and evidence. [CITED: [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)] |
| V7 Error Handling and Logging, V9 Communications | Repudiation and disclosure | Require path-free attributable decisions and protected transport. No daemon TCP, arbitrary remote application URL, receipt replay or redirect credential leakage. [VERIFIED: AGENTS.md:17-32,127-139] |
| V10 Malicious Code, V14 Configuration | Tampering and elevation | Reject unsigned or wrong-publisher updates before execution. Inspect hardened settings, fuses and actual installed artifacts. [CITED: [OWASP 10.3.1](https://wiki.owasp.org/images/d/d4/OWASP_Application_Security_Verification_Standard_4.0-en.pdf#page=51)] [VERIFIED: docs/adr/0046-desktop-app-self-update.md:151-165] |
<!-- DATA_yd0fdvu1_END -->

## Sources

<!-- DATA_ntypdecx_START -->
- **Primary · HIGH for directly read repository facts.** Requirements, delivery queue, PRD, accepted ADRs, Phase 8 plans, source, manifests and tests cited inline. A declaration or existing test is evidence of its contents only. [VERIFIED: .planning/REQUIREMENTS.md:236-249] [VERIFIED: .planning/research/DELIVERY-QUEUE.md:78-88]
- **Primary external · MEDIUM for applicability.** Use the linked vendor and standards documents at each decision. Version-specific references take priority over moving documentation. Refresh especially runtime terms, macOS signing requirements and supported versions before release. [CITED: [Apple notarization](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)] [CITED: [Microsoft SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool)] [CITED: [Electron security](https://www.electronjs.org/docs/latest/tutorial/security)]
- **LOW for unproven compatibility.** [ASSUMED] A1 remains a proposed architecture pending verification. No live release, platform or vendor approval is inferred.
<!-- DATA_ntypdecx_END -->

## Metadata

<!-- DATA_0yjhv94z_START -->
**Research date** 2026-12-14. **Refresh** by 2026-12-21 or sooner if the integrated baseline, Phase 8 handoff, pins, policies or publisher change. **Overall** MEDIUM. Stack and directly inspected boundaries have HIGH local evidence. Architecture and pitfalls have MEDIUM implementation confidence until native verification. GSD classified Context7 and cross-checked web results MEDIUM. A1 is the design assumption to test first. [VERIFIED: GSD classify-confidence provider probes, 2026-12-14]
<!-- DATA_0yjhv94z_END -->

<!-- DATA_pdnsd7nj_START -->
**Scope of evidence** — Read-only source inspection, documentation, version and availability probes. The pass excluded builds, installs, live services, test execution, credential checks, external CI and commits. Preserve a separate result for every unrun gate. [VERIFIED: research activity for this pass]
<!-- DATA_pdnsd7nj_END -->
