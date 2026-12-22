# Deferred items (07.40)

- Found during 07.40-17: `apps/api/src/modules/connectors/shares.int.test.ts` "every connector and share route has an org-B case" fails because plan 16 added `GET /api/v1/connectors/:p/who` without an org-B case in that list. Owner: plan 16's routes.
  Resolved in 533fc216b (org-B case added; 12/12).
- From 07.40-17: a URL change that clears shared accounts does not ask the 409 confirmation the organization's own account asks. Open for the phase verifier / 07.41.
- Found during 07.40-20's full `pnpm verify` (not caused by 07.40): five transfer integration tests fail with 409
  `transfer_changed` at confirm (`delg-transfer-grant`, `delg-transfer-taint`, `delg-transfer-handoff`,
  `delg-transfer-invite`, `delg-transfer-surface`). Reproduced in isolation, and also with the 07.40-20 drop reverted.
  The receipt's `sourceRevision` changes between preview and confirm: it hashes the source conversation's `xmin`
  (`chat/transfer-source.ts`), and the agent DM is renamed from the person's first message after the preview
  (ADR-0113, commit 6dfa5f2f5), which rewrites that row. Owner: the agent-chat titles work.
- Found during 07.40-20's full `pnpm verify` (environmental, not 07.40): `apps/desktop/src/main/mac-release.test.ts`
  "hashes final helpers before embedding" reads `apps/desktop/build/entitlements.mac.plist`, which is ignored by
  `.gitignore` (`build/`) and was never committed, so a clean worktree fails it.
