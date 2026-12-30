---
quick_id: 261230-usc
status: complete
date: 2026-12-30
adr: 0188
---

# Summary: the agent reads the sign-in page, the platform proves the sign-in

## What changed

| Where | What |
| --- | --- |
| `packages/contracts`, `packages/db` | The description an agent gives of a card. `browser_signin_requests.end_note` (migration `20270210090000_signin_end_note`). |
| `infra/sandbox/browser` | The reader with nine kinds of page is gone. `signin-form.mjs` checks what the agent points at. `signin-proof.mjs` compares the person's browser with a clean one. |
| `apps/api` | `signin-ask.ts` and `signin-words.ts`: the card from the description, step by step. A refused answer logs its code. |
| `apps/openclaw-channel` | `ocw_browser_signin` describes the page. Evaluation in `src/eval/sign-in`. |
| `apps/web` | The agent's words and the page's words apart, "reading the page", "refused by the site", "not confirmed". |

## Public pages checked (no account, nothing sent)

Real page, real model, real check of the platform, in the browser image of the workspace.

| Site | Result |
| --- | --- |
| TikTok | Ways to sign in, then phone with **Send code**, then phone and password. The decoy field and the unsent code are left out. |
| Instagram | User and password, or Facebook. |
| LinkedIn | User and password, or Google or Apple. Its page has no form, so a saved sign-in is one tap away and does not go by itself. |
| GitHub | User and password, Google, Apple or a passkey. |
| Reddit | Refused by the site's network security: said as blocked. |
| X | An empty page (403). The agent looks again; the instruction to call it blocked was added after this run and measured in the evaluation only. |

## Verification

- Integration, one file at a time on the v0.8.3 base: `signin-steps` 32, `signin` 13, `takeover` 22, `signin-real` 4,
  `agent-channel/browser` 30, `upgrade` 56, `migration-order` 3. `leak-sweep` 3, on the commit before that base.
- Real Chromium against local sites (`infra/sandbox/test`): 44, with hostile pages, decoy fields and unknown shapes.
  Fake broker: 55.
- Unit (contracts, plugin, the card, words and sites): 5,687. Types and guard clean.
- Real model, 13 pages in several languages: 13 of 13 with Claude and with Codex, on a subscription.

## Not tested

- A sign-in with a real account, and what these sites do when a sign-in is sent.
- The Playwright suite (`e2e/`): changed and type-checked, not run. It needs every image built.
- The phone's country code is the page's own choice, by the server's address. The agent can change it on request.
