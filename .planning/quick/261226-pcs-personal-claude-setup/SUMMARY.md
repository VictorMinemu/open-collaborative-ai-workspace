---
id: 261226-pcs
status: complete
date: 2026-12-26
---

On their own computer, a person's messages run with their own Claude Code setup (ADR-0135).

- Cause: `settingSources: ["project"]`, chosen so that saved approvals could not skip OCW's.
- Real run (adapter, CLI 2.1.357, Víctor's own setup): 72 GSD commands and 35 agents in the owner's turn, 0 in another
  person's turn of the same session. `npx gsd-core`, which his saved rules allow, still asked for approval.
- Codex already read the device's own Codex home (71 GSD skills).
- Open: the owner's hooks can approve tools in the owner's turns (accepted in the ADR).
- The same run inside the Git folder guard (ADR-0133): start, answer, change of author and release of the folder all worked.
- A security review after the first merge (PR #192) held the release back. Fixed before it: a bot's text that the owner
  approved (proposed prompt, edited waiting prompt), a process left unconfirmed when its flag settings failed, and
  a prompt with outside content (chat handoff), and approvals that are not rules (sandbox, added folders, auto mode guidance). Each was reproduced first.
- Checks: lint, guard, typecheck, contracts, the whole local-runtime suite and the API integration tests of prompt
  delivery. The full `pnpm verify` and the browser E2E were not run.
