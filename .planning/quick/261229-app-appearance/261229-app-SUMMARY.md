---
quick_id: 261229-app
status: complete
date: 2026-12-29
adr: 0163
migration: 20270120090000_appearance
---

# Appearance for a person and for a company

Settings › Appearance (everyone) and Settings › Company appearance (admins): theme, accent color, font, text size, chat
style and clock. Each value resolves person, then company, then the app's own. Nothing chosen paints nothing.

## What was built

- Server: columns on the person's profile, one table for the company (RLS), `GET /me` carries both, `PUT /me/appearance`,
  `GET`/`PUT /organization/appearance` (`rule.manage`, audited with the changed keys only).
- Accents are `#rrggbb` data. `accentPalette` derives the colors painted and keeps text at 4.5:1 or more.
- One clock formatter (`apps/web/lib/clock.ts`); a test refuses a time formatted anywhere else.
- Five chat styles in CSS over the same markup. Six self-hosted fonts, no external CDN.
- No flash: the last look is kept in the browser and painted before the first frame.
- Connection cards in chats are one compact frame. The desktop welcome window uses the app's colors; its placeholder went
  from 3.0:1 to 5.5:1 (light) and 5.9:1 (dark).

## Review findings, fixed

- A theme chosen before this change was lost when its first save failed: it is now kept until the server has it.
- The 16 px floor of phone fields in the small size compiled to 15 px.

## Verified

- Vitest: focused suites of contracts, db, api, web and desktop; `rls-isolation` 62/62; `pnpm guard`.
- Browser, isolated stack: `appearance.spec.ts` on desktop and mobile; `connect-by-talking`, `connect-shared` and
  `connect-manage` on desktop and mobile. The public-list journey runs once per database, on desktop only.
- Desktop workspace build: 207 of 256 assets.
- Not run: `pnpm verify` (the coordinator runs it on the integrated tree), a packaged desktop app, a real iPhone.

## Known limits

- A change reaches other open computers with their next `/me`, not in real time.
- `<input type="time">` and sentences written by the server keep their own clock.
- The first load on a new computer shows the app's look until `/me` answers.
- The Work Zone timeline and incognito chat keep their layout.

## Spanish interface: scope only

`apps/web` has about 4,800 different visible texts (23,500 words) in about 800 files, counted with a pattern, so ±20%.
There is no translation library and the locale is fixed in about 150 places. Proposal: a phase of its own. First the base
(catalog, `language` as one more value of this same person › company › app chain, dates), then screens by use: sign-in,
navigation, chats, personal agent, connections, Settings, and last admin, HR and Work Zone. A check should refuse new
texts outside the catalog, so that nothing regresses.
