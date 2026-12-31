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

## After the security review

Each correction has a test that failed with the code before it. H1, M1, M2, M3 and L4 are tested with hostile pages in a
real Chromium.

| Finding | Now |
| --- | --- |
| H1 a session nobody gave was "proved" and kept | `in` needs an answer, typing in the live view, or a hand-back. |
| M1 the proof showed that two browsers differ | An address counts only if the person's browser stays on it, and the stranger's is asked there. |
| M2 any element was "the button" | Only buttons, links and choices, never one that is or holds a frame, nor a robot check. |
| M3 the button was not checked again | Same words, role, form and no payment, checked under the pointer. Otherwise the answer is not sent. |
| Robot check | A form with one nobody answered is not sent: live view. Known by its shape: a frame or a box beside an empty hidden answer, in a closed shadow root too. |
| L1 | Only the user name can be read back. |
| L2 | A saved sign-in goes by itself only with a single button that sends the form. |
| L3 | The agent no longer names an address for the proof, and none is opened with its query. One the agent had opened is tried only when nothing else settles it, and only where a stranger is asked to sign in. |
| L4 | Out of the site, only a page that asks for a sign-in now can be read, also after an answer. |
| L5 | A saved sign-in in use is off by itself until the sign-in is proved. |
| L6 | A user name that is a card's number is not kept nor shown. |

Ten independent readings of the corrections followed. What they found and could be reproduced has a test that failed
before its fix.

| Reading | Found | Now |
| --- | --- | --- |
| First | 1 high, 5 medium, 3 low. The proof could replay a sign-in link in the person's browser; a hidden frame could take the press; the provider's private pages could be read in a first sign-in. | Fixed. |
| Second | No high, 5 medium, 4 low. A password refused after a robot check was the one saved; a choice could send an earlier answer to another site; the proof could sign the person out; the provider's pages after signing in by hand; checks without a frame. | Fixed, except one the ADR states: a lock notice shown only on the front page. |
| Third | No high, 3 medium, 4 low. A shortcut in the proof took a half-finished sign-in for one; ordinary buttons were taken for robot checks; the provider's pages after only pressing its button by hand. | Fixed. The shortcut is gone. |
| Fourth | No high, 1 medium, 6 low. A sign-in that a provider had finished and the site had not could pass for one; a page that moved while the card waited; a choice's button outside its form. An automatic review of the fixes added a touch on a phone, and a lock notice beside a form that is still shown. | Fixed. |
| Fifth | 2 high, 4 medium, 4 low. An automatic review had found that a choice in a closed shadow root was not checked. The same blind spot was in components, slots, tables, copies of an answer, and in the proof. | Fixed: one reading of what goes with a form, asked by every check. |
| Sixth | 6 high, 5 medium, 4 low, three of them new. A box or a choice that is really a button; what a button holds or a label names; copies of a password in a link or an address. | Fixed: a press counts as all it may set off, and the browser stops a page that takes a secret to another site. |
| Seventh | 3 high, 3 medium. Ways round that stop; and two honest cases it broke: a code page that sends itself was said not to be sent, and a short code found by chance stopped the way back from a provider. | Fixed. The ADR states what stays: the site's own script can always send what was typed there. |
| Eighth | No high, 5 medium, 6 low; the reading of forms was sound. The stop itself told the bot when it had guessed a short password; a window the page opened got round it; a company's name was taken for a secret; a button drawn as asleep passed for pressed. | Fixed, but for two the ADR states: a frame of the other site that is already open, and a short code that is by chance a whole value on the way back. |
| Ninth | 1 high, 3 medium, 3 low, all in the fixes of the eighth. A hidden button that only an Enter presses was no longer sent; a window could still leave while its first page loaded or while the sign-in was proved; a guess made before the answer, or escaped several times, still told the bot. | Fixed. |
| Tenth | 2 high, 3 medium, 2 low, all in the fixes of the ninth. A site that repeats a password in its address showed it to the bot; a number of the site's own switched the stop off for a short password; windows announced earlier vouched for later ones; honest windows with a long address were stopped. | Fixed, but for two: the ADR states that what the bot wrote itself is not stopped, and an Enter that takes more than five seconds to show anything is said not to be sent. |

## Verification

- Integration, one file at a time: `signin-steps` 42, `signin-real` 5, `signin` 13, `takeover` 22, `leak-sweep` 3,
  `signin-profile` 1, `agent-channel/browser` 30. On the commit before the corrections, which have no migration: `upgrade` 56,
  `migration-order` 3.
- Real Chromium against local sites (`infra/sandbox/test`): 103, with hostile pages, decoy fields and unknown shapes.
  Fake broker: 55.
- Unit (contracts, plugin, the card, the API's browser module). Types and guard clean.
- Real model, 13 pages in several languages, again after the instructions changed: 13 of 13 with Claude and with Codex.
- Public sign-in pages again, opened and described without a model, nothing sent: TikTok (the three pages), Instagram,
  LinkedIn, GitHub, Facebook, Google, Microsoft, Dropbox and Pinterest. Fields and buttons are accepted, and none is taken
  for a form with a robot check. Google's own button on LinkedIn is a frame: it is for the live view.

## Not tested

- A sign-in with a real account, and what these sites do when a sign-in is sent.
- The end-to-end suite: `browser-journey` and `sandbox-proof` run on the final commit; the results are in the pull request.
- The phone's country code is the page's own choice, by the server's address. The agent can change it on request.
