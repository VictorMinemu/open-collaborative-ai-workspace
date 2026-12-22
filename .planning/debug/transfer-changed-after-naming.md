---
status: awaiting_human_verify
trigger: "Five delg-transfer integration tests fail with 409 transfer_changed at confirm (grant, taint, handoff, invite, surface). Suspected: sourceRevision hashes conversation row xmin; ADR-0113/0114 async first-message naming rewrites the row between preview and confirm."
created: 2026-12-21T00:00:00Z
updated: 2026-12-21T22:20:00Z
---

## Current Focus

status_note: fix committed (45b356382), self-verified; awaiting human verify. bug_class: Bohrbug (race between the after-commit titler and the receipt revision; hit consistently by the test timing)
hypothesis: CONFIRMED - sourceRevision folds whole-row xmin of agent_chats (and, for AI chats, ai_chats + conversations); the ADR-0113 titler (and every agent reply via touchAgentChat) rewrites agent_chats title/emoji/activity between preview and confirm, so the recomputed revision differs -> 409
test: new apps/api/src/modules/transfers/delg-transfer-revision.int.test.ts (RED at the first confirm after a simulated rename)
expecting: GREEN after hashing row state minus title/emoji/activity columns; tainted flip and excerpt edit still 409
next_action: human confirms on staging that a transfer previewed right after the first DM post confirms; then archive and add KB entry

reasoning_checkpoint:
  hypothesis: "The 409 comes from agent_chats.xmin inside the source entitlement: the ADR-0113 titler updates title/title_source/emoji after the owner's first post, after preview and before confirm."
  confirming_evidence:
    - "Instrumented atoms: conversations xmin 889->889, agent_chats xmin 891->895; row went First chat/pending/chat -> Keep the milestone/auto/rocket"
    - "New deterministic test reproduces 409 by updating only title/title_source/emoji/last_activity_at between preview and confirm"
  falsification_test: "If excluding title/title_source/emoji/last_activity_at from the hashed agent_chats state still yields 409 in the new test or the five files, the hypothesis is wrong"
  fix_rationale: "ADR-0074 binds the receipt to audience, message revisions, references, permissions, requester and session. The chat name/emoji/activity are none of those; hashing the row value minus those columns keeps every other column (owner, agent, origin, tainted, archive) and every new column bound, while excerpts keep per-message xmin revisions and the destination keeps its audience digest."
  blind_spots: "bot_tasks xmin (task source) churns with task progress - same class, not changed here; messages.xmin per excerpt could churn if a message row gets non-content updates; jsonb timestamp text depends on session TimeZone (same pool settings for preview and confirm)"
  candidate_causes:
    - "code: revision uses whole-row xmin, a physical version, instead of the reviewed state"
    - "data/behaviour: ADR-0113 made the DM start pending, so the owner's first post now always schedules an async agent_chats write (before: only agent replies did)"
  and_gate: "yes - both are needed: the xmin-based revision (pre-existing) AND a background write to the same row inside the preview->confirm window (made routine by ADR-0113). Fixing the revision addresses both the titler and the agent-reply variant."

## Symptoms

expected: preview -> confirm of a transfer succeeds when nothing the person reviewed changed
actual: confirm returns 409 transfer_changed in five integration files
errors: 409 transfer_changed ("The conversation or audience changed. Review the selection again.")
reproduction: pnpm exec vitest run --project integration <file> --maxWorkers 1
started: after staging commit 6dfa5f2f5 (ADR-0113 agent chats named by first message), per earlier diagnosis (unverified)

## Eliminated

- hypothesis: the conversations row xmin (locked.version) changes between preview and confirm
  evidence: instrumented selectTransferSource; conversations xmin was 889 at both preview and confirm in delg-transfer-grant
  timestamp: 2026-12-21T22:00:00Z

## Evidence

- timestamp: 2026-12-21T21:57:00Z
  checked: pnpm exec vitest run --project integration apps/api/src/modules/ai-chat/delg-transfer-grant.int.test.ts --maxWorkers 1
  found: reproduces; confirm returns 409 transfer_changed
  implication: deterministic enough in the test setup to verify a fix

- timestamp: 2026-12-21T22:00:00Z
  checked: temporary console.log of revision atoms + agent_chats row in chat/transfer-source.ts at preview and confirm
  found: conv xmin 889 -> 889; agent_chats xmin 891 -> 895; agent_chats row "First chat"/pending/chat -> "Keep the milestone"/auto/rocket; last_activity_at and archived_at unchanged
  implication: the changing atom is the entitlement = canonicalJson({agentId, origin, version: agent_chats.xmin}); the write is the ADR-0113 titler (ai-chat/agent-chat-titles.ts conditional update of title/title_source/emoji), scheduled after the owner's first DM post

- timestamp: 2026-12-21T22:05:00Z
  checked: writers of agent_chats after insert (agent-chat-list.ts rename/emoji/archive, agent-chats.ts touchAgentChat, agent-chat-titles.ts titler + fallback)
  found: post-insert writes touch only title, title_source, emoji, last_activity_at, archived_at; touchAgentChat runs on every owner AND agent post (by:"agent" too)
  implication: besides the titler, the agent's reply between preview and confirm also bumps xmin -> same spurious 409 for real users

- timestamp: 2026-12-21T22:08:00Z
  checked: ADR-0074 "Transfer a reviewed selection"
  found: receipt commits to "the actual audience, message revisions, references, permissions, requester and session. A change requires review again."
  implication: title/emoji/activity time are not in that list; per-message revisions (excerpts) and destination audience digest are separate atoms and stay untouched

- timestamp: 2026-12-21T22:10:00Z
  checked: AI chat source path (ai-chat/transfer-source.ts shareableTransferRevision -> ai_chats xmin; locked.version conversations xmin)
  found: ai-chat/titles.ts renames conversations.name + ai_chats.title_source; service/run-loop/generations/members rewrite ai_chats last_model/last_activity_at/updated_at on each generation
  implication: same class: an AI chat previewed while its answer runs or its title lands gets a spurious 409 at confirm

## Resolution

root_cause: "selectTransferSource folded whole-row xmin of the source rows into the receipt's sourceRevision (agent_chats via the entitlement; ai_chats and conversations for AI chats); ADR-0113 made the owner's first DM post schedule an after-commit titler write to agent_chats (title/title_source/emoji), so a confirm after it recomputed a different revision -> 409 transfer_changed. The agent's reply (touchAgentChat) and AI chat generations/titles hit the same window."
fix: "Hash each source row as (to_jsonb(row.*) minus unreviewed columns)::text: conversations minus name; agent_chats minus title, title_source, emoji, last_activity_at; ai_chats minus title_source, last_model, last_activity_at, updated_at. Per-message excerpt revisions and the destination audience digest unchanged."
verification:
  repro_before: "delg-transfer-grant 409 at confirm; new delg-transfer-revision RED at first confirm after a simulated rename"
  after: "5 target files pass; delg-transfer-prompt/source/team/audience/preview/routes/revision, delg-isolation (5), delg-sharing-references, agent-chat-titles (11), delg-transfer-text unit (26) pass, one file at a time"
  stability: "grant + invite files 3 extra runs each, all green"
  mutation: "dropping 'tainted' from the hash -> new test fails at the taint 409 assertion (killed)"
  revert: "reverting ai-chat/transfer-source.ts alone -> new test 409 at the AI chat confirm (bug returns)"
  static: "pnpm --filter @ocw/api typecheck ok; biome on the 3 files ok; guard semgrep/codeowners/fields ok"
  oracle_type: specified (ADR-0074 receipt bindings)
  guardrail_verdict: accepted
files_changed: [apps/api/src/modules/chat/transfer-source.ts, apps/api/src/modules/ai-chat/transfer-source.ts, apps/api/src/modules/transfers/delg-transfer-revision.int.test.ts]
follow_up: "bot_tasks xmin (task source) still churns with task progress: same class, untouched"

