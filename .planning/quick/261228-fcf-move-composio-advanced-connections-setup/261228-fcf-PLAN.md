---
phase: quick-261228-fcf
plan: 01
type: execute
wave: 1
depends_on: []
files_modified:
  - apps/web/components/connectors/advanced-connections-settings.tsx
  - apps/web/components/connectors/advanced-connections-settings.test.tsx
  - apps/web/app/(app)/settings/mcp-servers/page.tsx
  - apps/web/app/(app)/settings/mcp-servers/page.test.tsx
  - apps/web/components/connectors/connections-page.tsx
  - apps/web/lib/advanced-queries.ts
  - packages/contracts/src/connect-copy.ts
  - packages/contracts/src/connect-copy.test.ts
  - apps/web/lib/notice-queries.ts
  - apps/web/lib/notice-advanced-link.test.ts
  - apps/web/components/agent/approvals/approval-item.tsx
  - apps/web/components/agent/approvals/approvals-page.test.tsx
  - apps/mobile/src/notice-actions.ts
  - apps/mobile/src/notice-actions.test.ts
  - apps/mobile/src/navigation.ts
  - apps/mobile/src/navigation.test.ts
  - e2e/tests/advanced-connections.spec.ts
  - docs/INSTALL.md
autonomous: true
requirements: [QUICK-261228-fcf]

estimate:
  tokens: 70000
  raw_tokens: 70000
  tasks: 3
  confidence: low

must_haves:
  truths:
    - "An admin with mcp.manage sees the Composio advanced connections setup as the LAST section of Settings › MCP servers, below the servers list and the external workspace access section"
    - "Settings › Connections no longer shows the advanced connections section to anyone; opening the old /settings/connections#advanced lands on /settings/mcp-servers#advanced"
    - "The section is a large, prominent card (icon, text-lg/xl heading, one-line lead, toned status pill, key field as the primary action) that works at 375 px wide"
    - "Neither the English nor the Spanish UI copy mentions the May 2026 Composio incident or asks customers to replace keys"
    - "Every notice, approvals-inbox fallback and mobile notice that pointed at /settings/connections#advanced now opens /settings/mcp-servers#advanced"
    - "All existing behaviour is kept: mcp.manage gate, hidden while the Bots module is off or loading, waiting count, Replace key, Turn off with confirm dialog, error and unavailable states"
  artifacts:
    - path: apps/web/app/(app)/settings/mcp-servers/page.tsx
      provides: "MCP servers page rendering the advanced connections section last"
      contains: "AdvancedConnectionsSettings"
    - path: apps/web/app/(app)/settings/mcp-servers/page.test.tsx
      provides: "Static-render proof of section order (servers, external, advanced)"
    - path: apps/web/components/connectors/advanced-connections-settings.tsx
      provides: "Prominent admin card, Bots-module gate, no self-link"
      contains: "useModule"
    - path: apps/web/lib/advanced-queries.ts
      provides: "ADVANCED_SETTINGS_HREF = /settings/mcp-servers#advanced"
      contains: "ADVANCED_SETTINGS_HREF"
    - path: packages/contracts/src/connect-copy.ts
      provides: "Copy without the incident sentence; complete advanced_settings_it; new advanced_settings_lead (en + es)"
  key_links:
    - from: apps/web/app/(app)/settings/mcp-servers/page.tsx
      to: apps/web/components/connectors/advanced-connections-settings.tsx
      via: "import and render after ExternalMcpSettings"
      pattern: "AdvancedConnectionsSettings"
    - from: apps/web/components/connectors/connections-page.tsx
      to: apps/web/lib/advanced-queries.ts
      via: "router.replace(ADVANCED_SETTINGS_HREF) when location.hash is #advanced"
      pattern: "ADVANCED_SETTINGS_HREF"
    - from: apps/web/lib/notice-queries.ts
      to: apps/web/lib/advanced-queries.ts
      via: "advanced_connections notice link"
      pattern: "ADVANCED_SETTINGS_HREF"
---

<objective>
Move the Composio "advanced connections" admin setup from Settings › Connections to the bottom of Settings › MCP
servers as a large, prominent card (it is admin-only: `mcp.manage`), drop the "Composio asked customers to replace
keys after the May 2026 incident" sentence from the en + es UI copy, and retarget every deep link to the new anchor.

User's words: "habría que mover la config de composio de conexiones al apartado de mcp ya que solo lo deben tocar los
admins de la empresa. y que sea grande e importante abajo y sin el mensaje de que composio pidió cambiar..."

Purpose: company-wide Composio setup sits with the other admin-only connection settings, where admins expect it.
Output: relocated and redesigned section, updated copy, retargeted links (web, mobile, e2e spec), updated INSTALL.md.

Scope guard: no API, permission, RLS, schema or policy change. The `mcp.manage` UI gate stays exactly as is (the API
remains the authority). INSTALL.md keeps its incident sentence (operator doc); only the UI copy loses it.
</objective>

<execution_context>
@~/.claude/gsd-core/workflows/execute-plan.md
@~/.claude/gsd-core/templates/summary.md
</execution_context>

<context>
@.planning/STATE.md
@./AGENTS.md
@apps/web/AGENTS.md
@apps/web/components/connectors/advanced-connections-settings.tsx
@apps/web/components/connectors/advanced-connections-settings.test.tsx
@apps/web/components/connectors/connections-page.tsx
@apps/web/app/(app)/settings/mcp-servers/page.tsx

Facts already verified by the planner (do not re-explore broadly):
- Branch `fix/composio-settings-in-mcp` already exists (from origin/staging); work on it.
- The worktree has NO `node_modules`. Run `pnpm install --frozen-lockfile` once (Node from `.nvmrc`) before any test.
- Tests run from the repo root with Vitest projects (`web` for `apps/web/**/*.test.{ts,tsx}`, `unit` for
  `packages/*/src` and `apps/*/src`). There is no per-package `test` script: use `pnpm exec vitest run <filters>`.
- `CONNECT_COPY` values are checked against `FORBIDDEN_CONNECT_WORDS` (mcp, server(s), servidor(es), api(s), url(s),
  tool(s), token(s), test(s), oauth, scope(s)...). New copy must NOT say "MCP server" / "servidor MCP". That is why the
  old component hard-coded the "Settings › MCP servers" link label outside the copy.
- `connect-copy.test.ts` pins the exact set of keys whose value mentions Composio; a new key mentioning Composio must be
  added to that list.
- `advanced-connections-settings.test.tsx` mocks `@/lib/permissions` with only `useCan`, and in state "on" counts
  exactly two `max-lg:h-11` occurrences (Replace key + Turn off; the closed Dialog does not render).
- `@/components/shell/module-gate` exports `useModule(id): "loading" | "on" | "off"`.
- `Badge` (`@/components/ui/badge`) has AA-verified `success`, `warning`, `secondary` variants; `bg-brand-soft
  text-brand-soft-foreground` are existing tokens; `KeyRound` is an existing lucide-react import in this codebase.
- The desktop app lazily imports the same `mcp-servers/page` and `connections/page`, so no desktop change is needed.
- Pattern for a page static-render test with mocked modules: `apps/web/app/(auth)/login/page.test.tsx`.
</context>

<tasks>

<task type="tracer" tdd="true">
  <name>Task 1: Advanced connections render at the bottom of Settings › MCP servers, not in Connections</name>
  <files>apps/web/components/connectors/advanced-connections-settings.tsx, apps/web/components/connectors/advanced-connections-settings.test.tsx, apps/web/app/(app)/settings/mcp-servers/page.tsx, apps/web/app/(app)/settings/mcp-servers/page.test.tsx, apps/web/components/connectors/connections-page.tsx, apps/web/lib/advanced-queries.ts</files>
  <behavior>
    - page.test.tsx (new): with the servers section, the external section, the advanced section and PageHeader mocked
      to marker stubs, the static markup of the MCP servers page contains all three markers in the order servers,
      external, advanced (advanced last, exactly once).
    - advanced-connections-settings.test.tsx: with `useModule` mocked to "off" or "loading" the component renders ""
      even when `useCan` returns true; with "on" the existing assertions keep passing (`id="advanced"` present).
  </behavior>
  <action>
    0. Run `pnpm install --frozen-lockfile` (the worktree has no node_modules).
    1. RED first: create `apps/web/app/(app)/settings/mcp-servers/page.test.tsx` following the login page test pattern
       (vi.mock before `await import("./page")`): mock `@/components/mcp/mcp-servers-settings`,
       `@/components/settings/external-mcp-settings`, `@/components/connectors/advanced-connections-settings` and
       `@/components/shell/page-header` with stubs that render distinct `data-section` markers; render the default
       export with `renderToStaticMarkup` and assert the index order servers < external < advanced. In
       `advanced-connections-settings.test.tsx` add `vi.mock("@/components/shell/module-gate", () => ({ useModule:
       vi.fn() }))`, default it to "on" in `render()`, and add a case asserting "" for "off" and "loading". Run them
       and confirm they fail for the right reason.
    2. In `apps/web/lib/advanced-queries.ts` export `ADVANCED_SETTINGS_HREF = "/settings/mcp-servers#advanced"` (as
       const) with a one-line doc comment (the admin section's anchor on Settings › MCP servers).
    3. In `advanced-connections-settings.tsx`: the exported component calls `useCan("mcp.manage")` and
       `useModule("bots")` unconditionally (hook order) and renders the admin view only when allowed AND the module
       status is "on" (same as before: Connections hid it while the Bots module was loading or off). Change the
       section width from `max-w-3xl` to `max-w-4xl` to match the MCP servers content. Replace the mount-time scroll
       effect with one that scrolls once (guard with a ref) when `location.hash === "#advanced"` and the status
       query has settled (success or error), because the section now sits below lists that load asynchronously; add
       `scroll-mt-4` to the section.
    4. In `mcp-servers/page.tsx` import the advanced section from `@/components/connectors/advanced-connections-settings`
       and render it LAST inside the scroll div, after the external workspace access section. The page stays a server
       component (the imported file is already "use client"). Update the PageHeader description only if it reads
       wrong; keep it otherwise.
    5. In `connections-page.tsx` delete the advanced section's import (line 8) and its render line inside Suspense
       (line 41); keep the Suspense around ConnectionsSettings. Add a backward-compatible redirect for old links: at
       the top of ConnectionsPage, BEFORE any early return, get `useRouter()` from `next/navigation` and a `useEffect`
       that calls `router.replace(ADVANCED_SETTINGS_HREF)` when `location.hash === "#advanced"`. Update the file's
       JSDoc with one sentence saying the company-wide advanced connections setup lives in Settings › MCP servers
       (admins) and old `#advanced` links are forwarded there; describe it in prose, do not name the component.
    6. Run the focused tests until green, then commit with an explicit pathspec (other agents may share the index):
       `git commit -m "feat(web): move advanced connections to Settings › MCP servers" -- <the six files>` after
       `git add` of the same paths.
  </action>
  <verify>
    <automated>cd "/Users/victor/.t3/worktrees/Open Collaborative AI Workspace/t3-c2b94819-0d57bfc67be73a1a" &amp;&amp; pnpm exec vitest run advanced-connections-settings mcp-servers/page.test connections-settings &amp;&amp; pnpm --filter @ocw/web typecheck</automated>
  </verify>
  <done>
    The MCP servers page test proves the advanced section renders last; the component test proves the Bots-module
    gate; `grep -c AdvancedConnectionsSettings apps/web/components/connectors/connections-page.tsx`
    prints 0; `grep -c ADVANCED_SETTINGS_HREF apps/web/components/connectors/connections-page.tsx` is at least 1;
    web typecheck passes; commit created.
  </done>
</task>

<task type="auto" tdd="true">
  <name>Task 2: Big, prominent card and copy without the incident sentence (en + es)</name>
  <files>packages/contracts/src/connect-copy.ts, packages/contracts/src/connect-copy.test.ts, apps/web/components/connectors/advanced-connections-settings.tsx, apps/web/components/connectors/advanced-connections-settings.test.tsx</files>
  <behavior>
    - connect-copy.test.ts: for en and es, `advanced_settings_disclosure` does not match /2026|incident/i;
      `advanced_settings_it` ends with "." (a complete sentence, no trailing link); `advanced_settings_lead` exists in
      both languages and is in the pinned Composio-key list.
    - advanced-connections-settings.test.tsx: for en and es the markup contains `advanced_settings_lead` and the
      shortened disclosure and does not contain "2026"; for every non-unavailable state it contains
      `advanced_settings_it` and does NOT contain `href="/settings/mcp-servers"` (no self-link); state "on" still has
      exactly two `max-lg:h-11`, Replace key and Turn off, no input; other states still show Gmail, "Composio key" and
      "Turn on for the company"; "unavailable" still has no button or input; the status element keeps `role="status"`
      and exactly the `advanced_settings_{state}` text.
  </behavior>
  <action>
    1. RED: update both test files per the behavior block and run them; they must fail.
    2. Copy in `packages/contracts/src/connect-copy.ts` (keep every key; key parity and placeholder parity hold):
       - en `advanced_settings_disclosure`: "Accounts connected through Composio are kept by Composio, not here. They
         can't be exported: if you stop using Composio, people sign in again."
       - es `advanced_settings_disclosure`: "Las cuentas conectadas con Composio las guarda Composio, no este espacio.
         No se pueden exportar: si dejas Composio, la gente vuelve a iniciar sesión."
       - en `advanced_settings_it`: "Prefer your company's own app for a service? Add it in the list above."
       - es `advanced_settings_it`: "¿Prefieres la aplicación de tu empresa para un servicio? Añádela en la lista de
         arriba."
       - new key `advanced_settings_lead`, placed next to the other `advanced_settings_*` keys in both languages —
         en: "Let people connect services that need a registered app, with one Composio account for the whole
         company." es: "Permite conectar servicios que necesitan una aplicación registrada, con una cuenta de Composio
         para toda la empresa."
       - Add `advanced_settings_lead` to the sorted Composio-key list in `connect-copy.test.ts`.
       None of these values may contain a FORBIDDEN_CONNECT_WORDS term (that is why the copy says "the list above",
       not the page name).
    3. Redesign the admin view in `advanced-connections-settings.tsx` as a large, prominent card at the bottom of the
       page (shadcn/ui + Tailwind only, mobile first). Keep `id="advanced"`, the ref and `scroll-mt-4` on the outer
       `section` (`mx-auto w-full min-w-0 max-w-4xl px-4 pt-2 pb-10 sm:px-6 sm:pb-12`). Inside it one card
       `grid min-w-0 gap-5 rounded-xl border bg-card p-5 shadow-sm sm:p-7`:
       - Header: `flex flex-wrap items-start justify-between gap-3`; left an icon tile (`grid size-11 shrink-0
         place-items-center rounded-lg bg-brand-soft text-brand-soft-foreground`, lucide `KeyRound` `size-5`,
         `aria-hidden`) beside a `min-w-0` text block with the `h2` (`font-semibold text-lg tracking-tight sm:text-xl`,
         copy `advanced_title`) and the lead (`text-muted-foreground text-sm`, copy `advanced_settings_lead`); right
         the status as `Badge` with `role="status"`, variant success for "on", warning for "needs_key", secondary for
         "off" and "unavailable", slightly larger (`px-2.5 py-1 text-xs`), text unchanged.
       - Disclosure box unchanged in content (both paragraphs), styled `grid gap-2 rounded-lg border bg-muted/40 p-4
         text-muted-foreground text-sm`.
       - Error, waiting count (emphasised: `rounded-lg bg-muted/60 px-4 py-3 font-medium text-sm wrap-anywhere`),
         Replace key / Turn off buttons, key field (primary action, `min-w-0 rounded-lg border bg-background pt-3.5`),
         and the confirm Dialog keep their exact logic, labels and handlers. Do not add any other element with the
         `max-lg:h-11` class.
       - Footer hint: `<p className={HINT}>` with only `advanced_settings_it` (complete sentence), separated by
         `border-t pt-4`. Remove the Link to the MCP servers page and the now-unused `next/link` import.
       Nothing that exists today may disappear (waiting count, replace, turn off, confirm, error, unavailable).
    4. Green: run the focused tests. Commit in two scoped commits with explicit pathspecs:
       `fix(contracts): drop the Composio incident sentence from advanced settings copy` (connect-copy.ts + test) and
       `feat(web): make advanced connections a prominent card` (component + test).
  </action>
  <verify>
    <automated>cd "/Users/victor/.t3/worktrees/Open Collaborative AI Workspace/t3-c2b94819-0d57bfc67be73a1a" &amp;&amp; pnpm exec vitest run packages/contracts/src/connect-copy.test.ts advanced-connections-settings mcp-servers/page.test advanced-connections-card &amp;&amp; pnpm --filter @ocw/contracts --filter @ocw/web typecheck</automated>
  </verify>
  <done>
    Both test files green; `grep -n "2026" packages/contracts/src/connect-copy.ts | grep -c "advanced_settings"` prints
    0 and `grep -c "mayo de 2026\|May 2026" packages/contracts/src/connect-copy.ts` prints 0; the component has no
    `next/link` import; two commits created.
  </done>
</task>

<task type="auto">
  <name>Task 3: Every old link opens the new place; docs; full local verification</name>
  <files>apps/web/lib/notice-queries.ts, apps/web/lib/notice-advanced-link.test.ts, apps/web/components/agent/approvals/approval-item.tsx, apps/web/components/agent/approvals/approvals-page.test.tsx, apps/mobile/src/notice-actions.ts, apps/mobile/src/notice-actions.test.ts, apps/mobile/src/navigation.ts, apps/mobile/src/navigation.test.ts, e2e/tests/advanced-connections.spec.ts, docs/INSTALL.md</files>
  <action>
    Mechanical retargeting (literal swaps, tests first so each fails before its source line changes):
    1. Web: in `notice-advanced-link.test.ts` and `approvals-page.test.tsx` (around line 347) expect
       "/settings/mcp-servers#advanced". Then `notice-queries.ts` (advanced_connections case, ~line 213) returns
       `ADVANCED_SETTINGS_HREF` and `approval-item.tsx` (~line 356) falls back to `ADVANCED_SETTINGS_HREF`, both
       imported from `@/lib/advanced-queries` (notice-queries uses relative `./advanced-queries`; advanced-queries does
       not import notice-queries, so there is no cycle). Tests keep the literal string so drift is caught.
    2. Mobile (separate app, keep literals): `notice-actions.ts` (~line 53) and its test (~line 14) use
       "/settings/mcp-servers#advanced"; `navigation.ts` (~line 34) swaps the single allowlisted hash path to
       "/settings/mcp-servers#advanced" and nothing else in the regex changes (fail closed). In `navigation.test.ts`
       (~lines 117-119): the new path maps to `origin + path`; "/settings/mcp-servers#other" throws; the old
       "/settings/connections#advanced" now throws.
    3. e2e (update only, do NOT run the e2e suite): in `e2e/tests/advanced-connections.spec.ts` (~line 144) first
       `page.goto` the old `/settings/connections#advanced` and `expect(page).toHaveURL` ending in
       `/settings/mcp-servers#advanced` (proves the forward), then continue with the existing `#advanced` checks
       unchanged. The member check at the end (Connections has no `#advanced`) stays.
    4. Docs: in `docs/INSTALL.md` (~line 754) replace "in **Settings → Connections** or on the request card" with "at
       the bottom of **Settings → MCP servers** (admins only) or on the request card". Keep the incident sentence and
       everything else.
    5. Commits with explicit pathspecs: `fix(web): open advanced connections on the MCP servers page` (web files),
       `fix(mobile): open advanced connections on the MCP servers page` (mobile files), `test(e2e): follow advanced
       connections to Settings › MCP servers` (spec), `docs: advanced connections live in Settings › MCP servers`
       (INSTALL.md). Before the LAST commit run `pnpm lint`, `pnpm typecheck` and then `pnpm verify` (cached; NEVER
       `--no-cache`) on the final combined tree; fix anything it reports. Do not push, open a PR or wait on CI.
  </action>
  <verify>
    <automated>cd "/Users/victor/.t3/worktrees/Open Collaborative AI Workspace/t3-c2b94819-0d57bfc67be73a1a" &amp;&amp; pnpm exec vitest run notice-advanced-link approvals-page apps/mobile/src/navigation.test.ts apps/mobile/src/notice-actions.test.ts &amp;&amp; pnpm typecheck:e2e &amp;&amp; pnpm lint &amp;&amp; pnpm verify</automated>
  </verify>
  <done>
    `grep -rn "settings/connections#advanced" apps/web/lib apps/web/components apps/mobile/src docs/INSTALL.md` finds
    only the mobile test's "now throws" assertion and connections-page's forward (via the constant, so it does not
    match); the e2e spec has the forward assertion; `pnpm verify` (cached) passes on the final tree; all commits
    created on `fix/composio-settings-in-mcp`, nothing pushed.
  </done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|-------------|
| browser → API | The admin UI only shows or hides controls; the API decides `mcp.manage` and owns the Composio key (unchanged) |
| notice / URL → client router | Hash-based deep links and the mobile allowlist decide which in-app path opens |

## STRIDE Threat Register

| Threat ID | Category | Component | Severity | Disposition | Mitigation Plan |
|-----------|----------|-----------|----------|-------------|-----------------|
| T-fcf-01 | Elevation of privilege | advanced-connections-settings.tsx on the MCP servers page | medium | mitigate | Keep `useCan("mcp.manage")` gate unchanged plus Bots-module gate; component test asserts "" without the grain and with Bots off/loading; API authorization untouched |
| T-fcf-02 | Tampering (open redirect) | connections-page.tsx legacy `#advanced` forward | low | mitigate | Target is the fixed constant ADVANCED_SETTINGS_HREF; no user-controlled value reaches `router.replace` |
| T-fcf-03 | Tampering | apps/mobile/src/navigation.ts allowlist | low | mitigate | Swap one literal only; regex unchanged; tests assert other hashes and the old path throw (fail closed) |
| T-fcf-04 | Information disclosure | Composio key field after the redesign | low | accept | Same `AdvancedKeyField` and save flow; no new rendering of key material; e2e spec still asserts the rejected key never reaches page content |
</threat_model>

<verification>
- Focused Vitest runs per task green (web, contracts, mobile).
- `pnpm --filter @ocw/web --filter @ocw/contracts typecheck`, `pnpm typecheck:e2e`, `pnpm lint` pass.
- `pnpm verify` (cached, never `--no-cache`) passes on the final combined tree before the last commit.
- E2E suite not run (spec updated only); no external CI started.
</verification>

<success_criteria>
- Admins see a large advanced connections card as the last section of Settings › MCP servers; Connections no longer
  shows it and old `#advanced` links forward to the new anchor.
- No en/es UI string mentions the May 2026 incident; the IT hint is a complete sentence with no self-link.
- All existing controls and states still work; tests prove the order, gates and copy.
</success_criteria>

<output>
Create `.planning/quick/261228-fcf-move-composio-advanced-connections-setup/261228-fcf-SUMMARY.md` when done.
</output>
