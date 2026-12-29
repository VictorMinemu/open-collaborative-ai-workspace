# 261229-app: Appearance (meeting of 2026-12-28, point 22) - context and decisions

Source: transcript 0:00:00-0:02:12, 0:56:03-0:56:48, 1:00:46. Decided by the thread (Víctor delegated); nothing here waits.

What exists: `next-themes` (light, dark, system) kept only in each browser's localStorage, tokens in `globals.css`,
self-hosted Geist, `app.person_preferences` (time zone), about 100 places that format a time on their own, half of them
12 h ("en") and half 24 h.

| # | Decision |
|---|---|
| D-01 | A setting left alone changes nothing: every value is nullable; person, then company, then today's look. |
| D-02 | A company theme is a default, never a lock ("que afecti per defecte a tots els treballadors"). |
| D-03 | Person values are columns of `app.person_preferences`; the company's are `app.organization_appearance`. |
| D-04 | Only `rule.manage`-level admins set the company theme (organization scope), decided by the API, audited with changed keys. |
| D-05 | The accent is `#rrggbb` data. Every colour used is derived in code (OKLCH) and reaches 4.5:1 for text, 3:1 for fills. |
| D-06 | Six typefaces, all self-hosted OFL files, one of them the computer's own font. Four text sizes. |
| D-07 | Text size scales the root size and, at build time, every `font-size`/`line-height` written in px. No `zoom`. |
| D-08 | Five chat styles: standard (today), one column, one column + bubbles, two sides, two sides + bubbles. CSS on row marks. |
| D-09 | One clock formatter (`lib/clock.ts`), `auto` = what each place shows today. A test refuses any other time formatting. |
| D-10 | A theme already picked in a browser is adopted once as the person's, so nobody's app changes colour. |
| D-11 | The last applied look is cached and applied before the first paint; `/me` carries the stored one. |
| D-12 | Work Zone's timeline keeps its layout (another thread owns it); it follows theme, font, size, accent and clock. |

Out: Spanish interface (scope only in the summary), the agent's default name, the rename to Tandem.
