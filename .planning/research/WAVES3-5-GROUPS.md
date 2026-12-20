# Waves 3–5 of the Agentes OCW report — groups

**Written:** 2026-12-13, while wave 2 runs (07.27 merged at `57e61762a`; 07.28 ‖ 07.30 in parallel worktrees, 07.29 after
07.28). Same rule as `WAVE2-GROUPS.md`: dependencies first, one inserted decimal phase per group (~30–42 plans, ~6 waves).
**Delivery rule updated by the owner on 16 December 2026.** Integrate on `feat/agentes-olas` and run the
[local checks](../../AGENTS.md#workflow) yourself. This also applies to the combined result after wave 5.
Keep CI local. Never trigger a remote workflow through publication unless the owner explicitly requests it.
**Parallelism:** groups marked ‖ share no surface with their neighbour and run in separate worktrees (own compose
project and port slot each).

## Wave 3 · background work and approvals (19 items)

| Group | Phase | Items | Depends on | Rationale |
| --- | --- | --- | --- | --- |
| 3.1 · Approvals that learn | 07.31 | H1, H2, H3, H4, H5, H8, H9 (shadow), E4, B6 | 07.26 approvals, 07.27 | One approvals model (ADR): subagent cards in the parent chat, connector-sheet defaults, grants for once / this task / 1 h / always, push to phone and desktop closed everywhere, plain-language reliability per action type, admin stats (no per-person figures under 5), the adaptive mode in 14-day shadow with its never-list, per-task preapproved tools inside that list, and 👍/👎 reaching the agent as a light signal (feeds H5 and F9). |
| 3.2 · Background work | 07.32 | E5, E6, E7, E8, E9, E10 | 07.31 (E4 grants, H1 subagent cards) | All on ADR-0042: the API-scheduled pulse (working hours, cost cap, off by default), factory routines offered by the interview, follow-ups lasting days or weeks with close conditions, missions (goal, 3–5 criteria, assumptions, steps, progress panel), `ocw_subagent_*` (named, parallel, ≤ 5 per task, one level, inherited tools, cascade stop) and failure notices with the exact fix step. |
| 3.3 · Chat ergonomics ‖ | 07.33 | A7, A8, B1, B9 | wave 1 section | "Ask about this" with an open channel/thread/session/file as context, the desktop global shortcut quick chat, queue + ⌘Enter steer in the bot DM (ADR-0051 confirmation), model and effort per chat within the bot's policy with "Automatic" and the ×N cost chip. Runs beside 07.31. |

## Wave 4 · connect everything (9 items)

| Group | Phase | Items | Depends on | Rationale |
| --- | --- | --- | --- | --- |
| 4.1 · Messaging channels | 07.34 | G6, G10, G11 | Agent Channel API (principle 9) | WhatsApp through the WhatsApp Web protocol with **Baileys** (owner's decision 2026-12-13: no official Meta Cloud API, no Business-app coexistence), one linked number per session in its own container, paired by QR, session keys sealed in the secret store; Telegram through the Bot API; both only as channels of the Agent Channel API. A shared number with ordered routing rules and hand-off to a person, public bots with purpose, hours, opt-out (BAJA) and per-contact / per-day / euro limits. ADR for messaging (states WhatsApp's terms risk of an unofficial client, accepted by the owner). Tests against a fake WhatsApp Web peer. |
| 4.2 · Keys, sign-ins, OCW MCP, quorum ‖ | 07.35 | G7, G8, G9, H10 | 07.31 | Keychain approvals per use (once / task / a while / always), password-manager import and a leak warning in chat; the `ocw` MCP server with 8 tools (always in Work Zone, OAuth for outside apps off by default); sealed browser sign-ins (user, password, 2FA seed, exact domain, up to 90 days, mail codes from the member's mailbox); approval types N of M, by role or by amount (one reject wins, the asker never counts). |
| 4.3 · Folders on your computer ‖ | 07.36 | I4, I8 | 07.22 Work Zone creation | `ocw_local_folder` over folders approved in the desktop app (relative paths, no overwrite when changed), and a server Work Zone over your folder: snapshot in (git branch or archive), patch out with Apply and marked conflicts, "in use on the server", one writer. Supersedes part of ADR-0033. |

## Wave 5 · delegation and mini apps (19 items)

| Group | Phase | Items | Depends on | Rationale |
| --- | --- | --- | --- | --- |
| 5.1 · Mini apps | 07.37 | J1, J2, J3, J4, J5, J6, B7 | 07.27, 07.31 | Pages and panels in an isolated frame on another origin with immutable versions (admins publish first), realtime document collections with schema and quotas, the `ocw.db.*` message bridge (no token, no network, the user's reads only) plus the web CSP, `ocw_app_draft` and data tools (reads taint, breaking schema changes need preview + approval), sharing (public = read-only or submit-only form, CSV export), boards as a data source, and rich replies (forms, questions, HTML pages, mini apps). ADR for mini apps. |
| 5.2 · Delegation and sharing ‖ | 07.38 | H6, H9 (active), A13, C13, D7 | 07.31, 07.35 | Delegated action (your permissions ∩ the bot's, "Agent of Víctor, on behalf of Víctor", approved and audited, incl. creating bots when allowed), the adaptive mode switched on by an admin, invite a colleague / hand a task to a team bot with a summary (never personal memory), file and folder sharing (person, team, channel; public links only if the org allows), and the GDPR export ZIP. ADR for delegated action. |
| 5.3 · Chat, meetings, usage, mobile ‖ | 07.39 | B5, B10, B14, I1, I2, I5, I7 | wave 1–2 | Quote/copy/copy as Markdown/pin, incognito chat (no content, no memory, 30-minute expiry, audit says only that it existed), chat export (Markdown, PDF, Files), meeting notes (Plaud connector and audio upload through the dictation engine → minutes, tasks, follow-ups), meeting prep 10 minutes before, the "Your usage" panel, responsive Agent section first then the mobile app notices. |

## Order

07.31 ‖ 07.33 → 07.32 ‖ 07.35 ‖ 07.36 → 07.34 → 07.37 ‖ 07.38 ‖ 07.39 → integrated local verification and handoff.
