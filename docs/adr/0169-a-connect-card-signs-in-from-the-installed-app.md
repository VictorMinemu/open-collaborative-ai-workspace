# ADR-0169 · A connect card signs in from the installed app

**Status** Accepted. Extends the "Connector sign-in from the installed client" section of
[ADR-0116](0116-installed-workspace-member-pass-through.md) to the `connect` card of
[ADR-0115](0115-conversational-connectors.md). Nothing in either is replaced.

**Date** 2026-12-29

## Context

In the installed app the provider's page opens in the system browser, which has no desktop session. ADR-0116 solved that
for Settings › Connections: the callback parks the outcome and sends the browser to a loopback on the starting machine
with a one-time release, and the starting session redeems it. The sign-in button of a chat's `connect` card never used
it. Its callback wanted the workspace's cookie in that browser, so a person who only uses the app ended in
`session_mismatch` after consenting, and the card stayed on "Opening Gmail…". Advanced connections (the way in for
Gmail with a company's own Composio account) have a callback of their own with the same check.

## Decision

- **The tap carries the loopback.** `POST /connect/:requestId/sign-in` takes the optional `loopback` and answers
  `flowId` when the request passes `installedMemberRequest`. A web tap ignores it and keeps the cookie-bound callback.
- **One ending.** `installed-completion.ts` parks an outcome, mints the release and answers the redirect for both
  callbacks. `POST /connectors/oauth/complete` redeems both, with ADR-0116's rules unchanged: the starting session,
  user and organization only, a constant-time release check, one use, 10 minutes.
- **The card is answered at the redemption**, by the same `complete` and `fail` the cookie callback uses, so it becomes
  its receipt or offers Try again, and the agent is told once. A refused release never touches the card.
- **An advanced connection is finished by one function** (`finishAdvanced`), which runs after the caller proved who came
  back: the cookie session on the web, the released session in the app. Every right is decided again inside it.
- **The consent is proved at the callback.** An advanced return carries no code, only an account id. Before a success is
  parked, the callback checks that the id is this flow's and asks the provider if the account is active. Otherwise the
  starter could call the callback early, keep the release, and redeem it after someone else consented through the link.
- **The app waits outside the card.** One sign-in per page, not tied to a card on screen. While it waits the card offers
  "Open the browser again", which opens the same address and starts nothing new.
- **Older workspaces.** A workspace from before this decision refuses the extra field with 400 before it decides
  anything. The app then sends the ordinary tap once.

Accounts the organization holds (a team's or the company's, through the service's own sign-in) and a bot's fixed account
keep the browser completion, as ADR-0116 decided.

## Consequences

- A person who never opened the workspace in a browser can connect Gmail from the app's chat.
- The threat analysis of ADR-0116 covers the card: an authorize address sent to someone else brings their release to
  their own machine, where nothing listens. The Composio link of such a flow is never stored.
- A person who closes the browser page can open it again, instead of waiting for the sign-in to lapse.
