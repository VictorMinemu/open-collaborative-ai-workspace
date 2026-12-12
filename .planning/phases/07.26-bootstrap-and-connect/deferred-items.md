# Phase 07.26 deferred items

Out-of-scope items, later-phase features and follow-up findings logged by the executors, collected at the phase gate
(07.26-42). None blocks the group; each is recorded for the owner's review and a later plan. ADR-0062 § Known limits
points here.

## Later phases (named in CONTEXT, not built here)

- **F2 — user skills:** a person's or a team's own skills. Imported IDEM user skills stay as flagged data files under
  `imported/idem/<date>/skills/` until then (D-18).
- **F3–F11 — the rest of the skills system:** scopes, versions, the Skills section, sharing, mandatory install,
  improvement, skills in Work Zone and AI chats, import/export. Only the two server-shipped system skills exist
  (`about-ocw`, `onboarding`).
- **G2 — a connector card per connector** (one card that explains a service, its tools and its state).
- **G4 audience — narrowing a proposal's audience** ("only for the proposer", "these teams"). An approved proposal makes
  the server available like any admin-registered server.
- **G5 — several named accounts per service** (a person's or a bot's second Holded account).
- **G9 — the browser sign-in vault and the browser step of G1** (connecting a service that has no MCP or API by signing
  in through the bot's browser).
- **Re-run triggers for the interview:** a role or team change and a monthly check-in. Today it re-runs only through
  `/perfil` / `/profile` or the offer.
- **Dream profile proposals:** the dream proposing `PROFILE.md` changes through the profile card.
- **Personal approval rules (adaptive approvals, wave 3):** the interview records "what I may do on my own" and "what I
  always ask first" as profile text only, never as ADR-0026 rules (D-12).
- **D7 — export my data.**
- **Gemini and Copilot imports:** only IDEM, ChatGPT, Claude and the paste path exist; a Gemini or Microsoft
  Copilot answer to the export prompt, pasted, covers them for now (no archive reader for either).
- **Vendors not verified for the directory:** `connector-directory.ts` lists only the 21 vendor-official entries
  verified with a source on 2026-12-11 (D-59); other vendors appear only through the registry as "Not reviewed". Adding
  one needs its official remote URL verified and dated.

## Follow-ups recorded by the plans

- **Six other e2e specs create a personal agent (plan 40's list):** `agent-consult-settings.spec.ts`,
  `bot-attachments.spec.ts`, `digest.spec.ts`, `html-preview-isolation.spec.ts`, `sandbox-tab.spec.ts`,
  `work-zone-proposals.spec.ts`. Their agent now starts an interview about 5 s after creation. Plan 42 ran all six
  together, unchanged: 73 passed, 4 skipped (desktop-only tests in the mobile project), 0 failed, so none needed the
  spec-local skip. Should one turn flaky on an interview message, it skips the interview with
  `POST /api/v1/agents/:id/onboarding { action: "skip" }`, never by weakening an assertion.
- **Pre-existing flake, 07.25 area:** `file-viewers.spec.ts:552` "the 12-page PDF … zoom steps and [ / ]" at 390 loses
  the current page on a zoom step in some runs (plan 40: 4 of 8 runs failed; `apps/web/components/files/pdf-viewer.tsx`,
  untouched by 07.26). Owner: the PDF viewer.
- **Pre-existing, HR:** `hr-onboarding.spec.ts` "history comes in from Excel" also fails on `main`; and a denied month
  confirm leaves the month `proposed` with nothing to decide (`hr/month-kind.ts` has no denied hook), which made one
  cross-spec HR precondition fragile (plan 40). Product behaviour for the HR owner to judge.
- **Pre-existing, chains:** `apps/api/src/modules/agent-channel/chains.int.test.ts` had 3 failures in plan 27's run
  ("Bea read the web…", "CR-02…", "CR-A-01 follow-up…"), not caused by 07.26.
- **Bot sheet `toolsOverLimit` (plan 27):** the count can undercount by up to 5 on a person's turn (Work Zone,
  automation proposal, DM memory writes) or a board turn; a documented approximation worth a UX decision.
- **Rename and loaded messages (plan 35):** after the profile card renames the agent, the author label above messages
  already loaded keeps the old name until a refetch (general chat behaviour, not 07.26's).
- **Agent sidebar time clip (plan 36):** a chat row's time clips ("4:26 P") when an unread dot is shown (pre-existing).
- **`bot-capabilities/memory.ts` direct flag read (plan 10's note):** `outsideContent()` still falls back to a direct
  `memory_files.outside_content` read when the file DTO does not carry the flag; it can go once every DTO path carries
  it (a cleanup, not a gap: the flag is read either way).
- **Interview row lock order, the remaining case (plan 42):** the start job's deadlock with the owner writing in the DM
  is fixed (the job now locks the DM's stream before the interview row). One theoretical case stays: the profile
  card's Save (conversation stream → `user:` stream → interview row) at the same moment as the owner's post in
  *another* chat with the same agent (that chat's stream → interview row → `user:` stream). Not observed in any run;
  the cure is to lock the row in `onboardingBlocksFor` only when it runs in that conversation.
- **Import page after a refused upload confirmation (plan 36):** fixed in plan 42 (`sendUpload`: the refusal shows on the
  source's step and the person can choose the file again); listed here only so the history is complete.

## For the owner (not editable by agents)

- **`.env.example`:** list the two new variables with their defaults and comments: `OCW_MCP_REGISTRY_URL` (default
  `https://registry.modelcontextprotocol.io`; empty or `off` disables the registry step for air-gapped installs; the
  registry operator sees the search text) and `OCW_IMPORT_MAX_BYTES` (default 64 MiB; effective limit min(value,
  `OCW_ATTACHMENT_MAX_BYTES` × 4, 256 MiB); a value above either cap fails boot). `docs/INSTALL.md` already documents
  both (plan 08).

## Manual checks for the owner (VALIDATION § Manual-Only)

- A real ChatGPT and a real Claude data export (the owner's own) parse as the fixtures do (AGS4-02).
- The vendor menu paths in the Import page instructions (ChatGPT, Claude) are current (U-23, AGS4-02).
- The live official MCP registry (not the fake) returns Holded lookalikes and no vendor record; the directory entry shows
  Checked by OCW and registry-only rows Not reviewed (AGS4-04).
- The desktop app opens an agent's `/agent/<botId>/import` link in the same window (AGS4-03).
- Optional: a real OAuth vendor as a team bot's fixed account; another member's call uses it (AGS4-06).

## Not run in this phase

- Nothing: the real-cell proof ran green in plan 41 (a/b/m + Stop, the three tools offered by the real OpenClaw); see
  `07.26-42-SUMMARY.md` for the gate's own runs.
