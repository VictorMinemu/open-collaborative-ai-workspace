# Wave 2 ("Ola 2 · skills, memoria y búsqueda") — groups

**Source:** the "Agentes OCW" report, v2 of 2026-12-07 (`/tmp/ocw-informe/agentes-ocw-lista.html`, local only),
section "Orden de trabajo": *Ola 2 · F2–F4, F6–F11, D1–D5, D8–D11, B3, B8, C8–C10, C14, G2, G4, G5, K5, K6* (28 items).
**Written:** 2026-12-12, after wave 1 shipped as phases 07.22–07.26 (main at `b6b720f9b`).
**Rule used to cut:** dependencies first. Each group is one inserted decimal phase of ~30–42 plans in ~6 waves, like
wave 1's four groups (07.23 → 07.26). A group only uses what an earlier group (or wave 1) already shipped.

## Dependency facts that drive the cut (checked in the code on 2026-12-12)

- Skills today: only the 07.26 `skills` module with two server-shipped system skills (`about-ocw`, internal
  `onboarding`), `ocw_skill_read`, a per-turn listing; no database tables, bots run with `skills: []`, the AI chat
  "Skills" toggle says "not available yet", Work Zone loads only the repository's own skills. Everything that *uses*
  skills (F4 suggestions, F9 improvement, C10's skill card, B8's skill list) needs the platform skills first.
- The nightly dream (D3) is the engine of F4 (suggest skills and automations from patterns) and F9 (propose skill
  diffs); it needs the memory conventions of D1/D2 to write into and the skills store to propose against.
- `ocw_memory_search`, `ocw_recall` (D4) and `ocw_search` are the bot faces of the unified internal search (D9); D9 and
  web search share one reranker (D10); deep research (D11) is built on D8 + D10 and the long tasks of ADR-0042.
- C8, C9, C14 extend the 07.25 Files viewers and editor; G2, G4, G5 extend the 07.26 connector work; K5, K6 extend the
  07.22 Work Zone creation path; B3 extends the 07.23 activity label. None of these blocks the others.

## The groups

| Group | Phase | Items | Rationale (one line) |
| --- | --- | --- | --- |
| 1 · Platform skills | **07.27** `platform-skills` | F2, F3, F6, F7, F8, F10, F11, B8 | The skills store (scopes, immutable versions, installs, sharing, mandatory installs, review, import/export) and its delivery to bots, Work Zone and AI chats come first, because F4, F9 and C10 build on it. |
| 2 · Unified search and web research | 07.28 | D8, D9, D10, D11, D4 | One internal search (text + semantic, permission-filtered before ranking) and one layered web search share one reader/reranker; `ocw_search`, `ocw_recall` and `ocw_memory_search` and deep research sit on top, and group 3's memory tools use them. |
| 3 · Memory that grows and learns | 07.29 | D1, D2, D3, D5, F4, F9 | Size budgets, topics and people folders with automatic indexes, the nightly dream (apply in personal, propose in shared), writing-style learning, and the dream's proposals of skills, automations and evaluated skill diffs — needs group 1's skills and group 2's search. |
| 4 · Files, activity, connections and Work Zone by the agent | 07.30 | C8, C9, C10, C14, B3, G2, G4, G5, K5, K6 | Independent extensions of wave-1 surfaces: table/media/JSON viewers and typed cards (C10 shows skills, so after group 1), text history for every file and per-turn sandbox snapshots, the live activity line for every bot tool call, the connector sheet, member MCP audiences and named multi-accounts, sessions without a project and projects created by the agent through a card. |

Order: 07.27 → 07.28 → 07.29 → 07.30. Group 4 only depends on group 1 (C10's skill card) and can run in parallel with
groups 2–3 if the owner wants two worktrees.

## Items placed outside a strict reading of the report

- `ocw_memory_search` is named in D2 and D9; it is built in group 2 (the search engine) and used by group 3.
- F9's signals include 👎 reactions, which arrive with B6 in wave 3; group 3 uses the signals that exist (corrections,
  edits, "always do X") and reads reactions when B6 lands.
- F1's other system skills (memory, schedules, sub-agents…) are not in wave 2; group 1 ships only the machinery and keeps
  `about-ocw` as the one system skill, plus whatever system skill its own features need to explain themselves.
