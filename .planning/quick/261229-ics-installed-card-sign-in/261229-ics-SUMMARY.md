# Quick 261229-ics: a connect card finishes its sign-in from the installed app

**Problem.** After #231 the app opens the browser, but a sign-in tapped on a chat's connect card still needed the workspace's own session in that browser. Without it the callback answered `session_mismatch` and the card stayed on "Opening Gmail…". Both ways in had it: the service's own sign-in and advanced connections.

**Change (ADR-0169).** The tap sends ADR-0116's loopback. Both callbacks park the outcome and send the browser to that loopback with a one-time release, and `POST /connectors/oauth/complete` redeems it for the session that tapped, then answers the card. While the app waits, the card offers "Open the browser again". A workspace that does not know the field yet gets the ordinary tap.

**Not covered.** A team's or the company's account through the service's own sign-in, and a bot's fixed account, still finish in a browser with the workspace open.

**Security review.** An advanced return carries no code. Whoever started a flow could call its callback before anyone consented, keep the release, and redeem it after someone else consented through the link. The callback now asks the provider before it parks a success. A new test connected the account before the fix and is refused after it.
