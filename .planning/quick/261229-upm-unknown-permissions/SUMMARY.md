# Unknown permissions no longer empty the installed app's menu

**Problem.** v0.7.7 added the permission `messaging.personal`. The desktop app carries its own copy of the contracts, and
`MyPermissions` lists the known names strictly. An installed app older than its server therefore refused the whole
`GET /me/permissions` answer, `usePermissionCheck()` said no to everything, and Work Zone, Skills, Memory and every other
permission-gated entry left the sidebar. Nothing was lost on the server.

**Reproduced.** The v0.7.6-staging.1 schema accepts `work_session.read, skill.use` and refuses the same list with
`messaging.personal` added (`permissions.2`).

**Change.** `MyPermissionsReply` in `packages/contracts/src/permissions.ts` is how a client reads that answer: names it
does not know are dropped, everything else stays strict. Both web readers now share one `permissionsQuery`. The API still
answers with the strict `MyPermissions`, and still decides every action.

**Checked.** The new tests failed first (contracts and web). 37 test files, 809 tests, that read permissions or the
desktop operations; types of contracts and web; Biome. Not run: the full `pnpm verify`.

**Not covered.** Apps already installed (v0.7.6 and older) keep the strict list. They need the update to v0.7.7 or later.
