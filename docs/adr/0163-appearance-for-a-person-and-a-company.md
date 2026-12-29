# ADR-0163: How the app looks, for a person and for a company

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

The app had one look and a light or dark theme that each browser kept for itself. People asked to choose a typeface, a
text size, the layout of a chat and a 24-hour clock, and companies asked for their own color as the default for everyone
(meeting of 2026-12-28, point 22). About 100 places formatted a time on their own, half of them in 12 hours and half in 24.

## Decision

1. **Six values, three layers.** Theme, accent color, typeface, text size, chat style and clock. Each one resolves alone:
   the person's, else the company's, else the app's (`resolveAppearance` in `@ocw/contracts`). Null means "not chosen
   here". With nothing chosen anywhere the page carries no attribute and the app is the one it always was.
2. **A company's look is a default, never a lock.** Only who holds `rule.manage` on the organization (admins) reads and
   sets it, at `/api/v1/organization/appearance`. The API decides, and the audit event `organization.appearance_updated`
   names the values that moved. A person's own look is theirs: `PUT /api/v1/me/appearance`, not audited.
3. **Stored on the server.** The person's values are columns of `app.person_preferences`, the company's are the row of
   `app.organization_appearance` (RLS by organization). Both travel in `GET /me`, where a value a client does not know
   reads as not chosen.
4. **The accent is data, never CSS.** It is one `#rrggbb`, checked by Zod and by the database. Every color painted is worked
   out from its numbers in OKLCH (`accentPalette`): 3:1 for fills against every surface, 4.5:1 for text on them and in
   them, light and dark. When the picked color cannot do that, a near shade is used and the settings page says so.
5. **Typefaces are ours.** Five OFL fonts served by the app and the computer's own. No request to another site.
6. **Text size** scales the root font size and, at build time, each `font-size` and `line-height` written in px
   (`scripts/postcss-text-scale.mjs`, in the web and desktop builds). No `zoom`.
7. **Chat styles are CSS over row marks** (`data-chat-row`, `data-chat-own`, `data-chat-body`), so the message components
   have no second layout. `standard` keeps what each chat does. The Work Zone timeline and incognito chats keep theirs.
8. **One clock.** Every time of day the web paints goes through `lib/clock.ts`; `auto` keeps the clock each place had. A test
   refuses a time formatted anywhere else.
9. **No flash.** The browser keeps the attributes painted last and an inline script (with the page's nonce) puts them back
   before the first frame; the installed app does the same before it renders. That script can only set `data-*`
   attributes and `--ocw-*` variables.
10. A theme picked in a browser before this decision is taken over once as the person's, so nobody's app changes color.

## Consequences

- A look changed on one computer reaches another one on its next load or its next `/me`; there is no push for it.
- Someone who gives their theme back and later opens a browser that never ran this version has that browser's old theme
  taken over again. One tap undoes it.
- Sentences the server writes (cards, an agent's words) and the browser's own time fields do not follow the clock.
- The first load on a new computer paints the app's look until `/me` answers; there is nothing kept there yet.
- A theme an agent writes for a person or a company fits this contract as it is: six checked values and never a stylesheet.
