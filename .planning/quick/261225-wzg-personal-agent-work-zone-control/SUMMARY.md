# Personal agent control of Work Zone sessions

From the private chat, the personal agent lists and reads the owner's existing Work Zone sessions and proposes prompts, stops, queue edits, settings, titles, settling and archiving. The owner approves each change on its card or in a review that shows the exact text. Stopping the owner's own running turn is immediate. See ADR 0129.

The change runs the code behind the Work Zone's own controls and rechecks access, the turn, the prompt version, the title and the settings. The settings route and the agent share one function; the settings, slash, steer, queue, rename, settle and lifecycle suites cover that extraction. A cross-tenant case for both routes uses an existing session of the other organization.

The Playwright journey passed on desktop and mobile against a local production build with an isolated API, database, simulated cell and a fake runtime device: read a session, propose a prompt, approve it, see it run, then rename the session from the chat card. No live session or deployment was involved. This does not measure how often a live model selects the correct tool.

`pnpm verify` passed lint, guards and types, and was stopped by a 40-minute limit during the tests on a machine shared with another full run. The files it had not passed were run separately. Seventeen files failed under load (two session-list budgets, dropped database connections) and passed when repeated with fewer workers.
