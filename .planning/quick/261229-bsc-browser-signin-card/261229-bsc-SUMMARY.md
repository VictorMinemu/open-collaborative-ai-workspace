# 261229-bsc: the browser's sign-in card comes when it is asked for

**Seen.** A bot asked for a sign-in at one site and then, minutes later, needed another site. It said that a sign-in card
was pending, and no card was there to answer.

**Cause.** One live sign-in request per page. While the first one waited, asking for the second answered `signin_pending`
and posted nothing. The production records show three such refusals in two minutes.

**Changed** (ADR-0172)

- `apps/api/src/modules/browser/signin-steps.ts`, `signin-vault.ts`: asking again at another site or in a later turn ends
  the waiting request and posts a new card. What was already typed goes on in the new one.
- `apps/openclaw-channel/src/browser-tools.ts`: the refusal no longer tells the bot that a card is visible.
- `apps/web/components/browser/sign-in-card-body.tsx`: the replaced card points to the newer one.
- `infra/sandbox/browser/agent.mjs`: signing in by hand at the site the person approved keeps that sign-in on a page that
  held another site's session, as the card already did. A third site gets nothing.

**Checked**

- Each new test failed before its change: the four in `signin-steps.int.test.ts` and "signs in to another by hand" in
  `infra/sandbox/test/signin-form.test.mjs` (real Chromium against a local site).
- `signin.int.test.ts`: a third site gets nothing on the first hand back nor on the second. The second failed with an
  earlier version of the rule.
- Integration: `signin-steps`, `leak-sweep`, `signin`, `takeover`, `live-view` and `agent-channel/browser` passed.
- Browser agent: `signin-form` 19 and `private-signin` 2 passed.
- Web browser components and the channel plugin's unit tests, types, Biome and guard passed. No `pnpm verify`.

**Not checked.** A real Facebook or TikTok sign-in, and the card in a running app.

**Deploy.** API, web, OpenClaw cell image and browser image. No migration.
