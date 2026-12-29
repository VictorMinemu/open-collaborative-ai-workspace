# Plan

## 1. Payments card and the way out

- `ApprovalHeadline.open { label, target }`, a validated in-app route, set by the owning kind for this viewer only.
- `hr/access.ts` `openInHr`: the link only when the resolver allows the viewer the HR grain it needs.
- The month: "Payments to confirm · {month}" and one sentence that says what confirming does.
- Web: an "open" item and the generic review link to `open.target`.
- Tests first: `hr/month.int.test.ts` (manager, member), `approvals-page.test.tsx`, `approvals.test.tsx`.

## 2. IDEM import

- `import-worker.mjs`: find the folder with `memory.md` below the top; two separate ones are refused. Skip
  `jobs/heartbeat.md`. Answer a file's text up to 1 MiB, mark a longer one, count the files that do not fit.
- `service.ts` `previewOf`: secrets are removed from the whole text, then an IDEM text over 64 KiB is split at a heading,
  a blank line or a line. A file goes in whole or is counted in `leftOut`.
- Web: the count of what was left out, and what IDEM's import does not read.
- Tests first: `parse.test.ts`, `service.int.test.ts` (or a unit test of `previewOf`), `import-page.test.tsx`.

## 3. The agent gives the link

- `about-ocw`: its description and Import line say to send the person to Import.
- `/skills/read`: a personal agent reads `/agent/<agent-id>/…` with its own id, so the link is real.
- Tests first: `skills.int.test.ts`.

## Checks

Focused tests with `--maxWorkers=3`, types of the touched packages, Biome, `pnpm guard` once. No `pnpm verify`.
