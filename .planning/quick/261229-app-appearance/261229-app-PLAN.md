---
quick_id: 261229-app
mode: quick-full
date: 2026-12-29
must_haves:
  truths:
    - A person who touches nothing sees today's app, light or dark, web and desktop.
    - A person's look follows them to another browser and shows no flash on reload.
    - An admin sets the company's defaults; a member cannot, and the change is audited.
    - A person's own choice wins over the company's, and "Use company default" gives it back.
    - No accent an admin types can make text unreadable or inject CSS.
    - 12 h and 24 h reach every place the web paints a time.
    - One organization never reads or writes another's look.
  artifacts:
    - docs/adr/0163-appearance-for-a-person-and-a-company.md
    - packages/db/drizzle/20270120090000_appearance
    - packages/contracts/src/appearance.ts
    - apps/web/lib/clock.ts
    - apps/web/components/settings/appearance
---

# Appearance

1. **Data and rules**: contracts (values, resolution, accent derivation, contrast), migration, RLS, routes, audit. Tests
   first: contrast over a sweep of colours, isolation, permission, audit, upgrade.
2. **Applying it**: root attributes and variables, cache before paint, adoption of the browser's theme, fonts, text
   scale plugin for both builds, chat styles.
3. **Clock**: one formatter, every time site moved to it, guard test.
4. **Settings**: Settings › Appearance (person) and Settings › Company appearance (admins), theme menu saves to the server.
5. **Fixes**: compact connection cards, desktop onboarding without the violet glow and with readable placeholders.
6. **Proof**: focused tests, typecheck, Biome, `pnpm guard`, captures desktop/phone in light/dark.
