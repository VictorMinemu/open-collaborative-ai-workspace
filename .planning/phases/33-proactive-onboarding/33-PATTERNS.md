# Phase 33: Proactive onboarding - Pattern Map

**Mapped:** 2026-12-28
**Files analyzed:** 34 (new + modified, tests included)
**Analogs found:** 33 / 34 (fog keyframe block has only a partial analog)

All paths below are git-tracked source (no mirrors). Line numbers are from the tree at `0f6530984`.

## File Classification

| New/Modified File | Role | Data Flow | Closest Analog | Match |
|---|---|---|---|---|
| `apps/web/components/agent/onboarding/fog-background.tsx` (new) | component (server-safe, no hooks) | none (pure markup) | `apps/web/components/agent/onboarding/interview-strip.tsx` (folder/style), `.wz-shimmer` in `app/globals.css` | role-match |
| `apps/web/components/agent/onboarding/onboarding-hero.tsx` (+ `FogOrb`) (new) | component | request-response (calls `start()`) | `apps/web/components/agent/onboarding/interview-offer.tsx`, hero block of `today/today.tsx` L466-490 | exact |
| `apps/web/components/agent/onboarding/onboarding-hero.test.tsx` (new) | test | - | `apps/web/components/agent/onboarding/interview.test.tsx` | exact |
| `apps/web/components/agent/onboarding/fog-contrast.test.ts` (new, pure) | test | transform | `packages/contracts/src/memory.test.ts` style pure asserts; tokens read from `app/globals.css` | partial |
| `apps/web/components/agent/agent-empty-state.tsx` (mod) | component/container | request-response (create mutation) | itself (L52-104) | self |
| `apps/web/components/agent/today/today.tsx` (mod) | component | event-driven (typed dialogue) | itself (L38-50 props, L322-342 typed create, L466-490 hero, L559 composer bar) | self |
| `apps/web/components/chat/private-bot-chat-view.tsx` (mod: subtle fog in tray) | component | - | itself L786-792 (`data-chat-tray`), L1059-1066 (`stripNode`) | self |
| `apps/web/app/globals.css` (mod: `--fog-*` tokens, `.ocw-fog`, 5 keyframes) | config/style | - | `--agent-*` tokens L101-116 / L173-188, `.wz-shimmer` L301-334, `glass-primary` L283-294 | role-match |
| `apps/web/components/chat/profile-card.tsx` (mod) | component | - | itself L175-178 (sections), L198-215 (size refusal literal "4 KB") | self |
| `apps/web/components/chat/profile-card.test.tsx` (mod L457) | test | - | itself | self |
| `apps/web/components/chat/profile-edit-dialog.tsx` (mod: doc comment L88 "4 KB") | component | - | itself | self |
| `apps/web/lib/text-file-adapter.ts` (mod: `PROFILE_TOO_LARGE` literal) | utility | - | itself L626-656 | self |
| `apps/web/lib/text-file-adapter.test.ts` (mod L433-448, L547) | test | - | itself | self |
| `packages/contracts/src/memory.ts` (mod) | model/contract | - | itself L39, L531-539, L616-633 | self |
| `packages/contracts/src/memory.test.ts` (mod L481-528) | test | - | itself | self |
| `packages/contracts/src/memory-growth.test.ts` (mod L23) | test | - | itself | self |
| `packages/contracts/src/onboarding.ts` (mod L50-55) | model/contract | - | itself | self |
| `packages/contracts/src/onboarding.test.ts` (mod L113-114) | test | - | itself | self |
| `packages/contracts/src/bot-capabilities.ts` (check: `TURN_PERSON_CONTEXT_BYTES` L601, `currentProfile` L634-637, doc L951 "4 KiB") | contract | - | itself | self |
| `apps/api/src/modules/skills/system/onboarding/SKILL.md` (rewrite, `version: 2`) | config (skill text) | - | itself (103 lines) | self |
| `apps/api/src/modules/skills/loader.test.ts` (mod L515-553) | test | - | itself | self |
| `apps/api/src/modules/memory/files.ts`, `profile.ts`, `profile-style.ts`, `profile-kind.ts` (comments only; logic reads `MEMORY_LIMITS`) | service | CRUD | themselves | self |
| `apps/api/src/modules/memory/files.test.ts` (L126-160), `profile.int.test.ts` (L89, L358-405), `outside-content.int.test.ts` (L13, L312, L346-368) | test | - | themselves | self |
| `apps/api/src/modules/agent-channel/profile-propose.ts` (comment L31) + `profile-propose.int.test.ts` (L7, L215) | service/test | request-response | themselves | self |
| `apps/api/src/modules/agent/person-context.ts` (L217-228) + `person-context.int.test.ts` | service | transform | itself | self |
| `apps/api/src/modules/bot-capabilities/memory.ts` (`loadTurnMemory` L233-290, `forTurn` L170) | service | transform | itself | self (no change expected: budget 8 KiB > 6 KiB) |
| `apps/openclaw-channel/src/agent-channel-protocol.ts` (L229 `profileBytes`, L2580-2589 `PROFILE_SECTIONS` mirror) | contract mirror | - | itself | self |
| `apps/openclaw-channel/src/profile-tool.ts` (schema from `PROFILE_SECTIONS`, L61, L165) + `profile-tool.test.ts`, `plugin-contract.test.ts` L6802-6905 | tool/test | - | themselves | self |
| `apps/openclaw-channel/src/api-client.ts` (comment L1447-1448 "seven sections", "4 KiB") | client | - | itself | self |
| `docs/adr/0141-proactive-onboarding.md` (new) | doc | - | `docs/adr/0140-sessions-from-before-host-consent.md` (current short format), `0062` (superseded parts) | exact |
| `AGENTS.md` row "Agent section and agent chats" (`PROFILE.md` (4 KiB …)` → 6 KiB) | doc | - | AGENTS.md L46 | self |

## Pattern Assignments

### `fog-background.tsx` (new, component, no hooks)

**Analog for file shape:** `apps/web/components/agent/onboarding/interview-strip.tsx` (L1-16: `"use client"` header, lucide imports, a doc comment naming the decision ids). FogBackground has **no hooks**, so omit `"use client"` (server-safe per UI-SPEC § Component Inventory). Use `cn` from `@/lib/utils` like `agent-empty-state.tsx` L17.

Markup is fixed by UI-SPEC § 2.2:
```tsx
<div className={cn("ocw-fog", className)} data-variant={variant} data-motion={motion ?? "on"} aria-hidden="true" data-testid="fog-background">
  <div className="ocw-fog__layer" data-cloud="indigo" />
  <div className="ocw-fog__layer" data-cloud="violet" />
  <div className="ocw-fog__layer" data-cloud="blue" />
  {variant === "hero" ? <div className="ocw-fog__layer" data-cloud="warm" /> : null}
</div>
```

### `app/globals.css` (tokens + `.ocw-fog`)

**Token analog** (`:root` L101-116, mirrored in `.dark` L173-188): colours mixed with alpha as tokens, components never pick colours.
```css
  --agent-indigo: oklch(0.511 0.262 276.97);
  --agent-indigo-soft: color-mix(in oklch, var(--agent-indigo) 14%, transparent);
```
Put `--fog-indigo|violet|blue|warm|panel|subtle` right after the `--agent-*-soft` block in both `:root` and `.dark`. If Tailwind needs `bg-(--fog-panel)` only, no `@theme` entry is needed (arbitrary var syntax); the `--color-agent-*` mapping at L242-257 is only for named utilities.

**Animation analog** (`.wz-shimmer`, L301-334): class + `@keyframes` + reduced-motion block colocated:
```css
.wz-shimmer { …; animation: wz-shimmer 2s linear infinite; }
@keyframes wz-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
@media (prefers-reduced-motion: reduce) {
  .wz-shimmer { animation: none; … }
}
```
Add `.ocw-fog` right after this block with the same structure: base, `__layer`, `[data-cloud=…]` geometry, `[data-variant=subtle]`, `[data-motion=off]` (`animation-play-state: paused`), `@keyframes ocw-fog-in|a|b|c|d`, `@media (prefers-reduced-motion: reduce)`, `@media (forced-colors: active)`, `@media print`. Budget ≤ 3 KB. No `filter`/`backdrop-filter`/`mix-blend-mode`.

**CTA surface:** reuse `@utility glass-primary` (L283-294) as-is; do not copy it.

### `onboarding-hero.tsx` (new)

**Analog:** the current hero inside `today/today.tsx` L466-490 (greeting classes to keep verbatim) and the offer card `interview-offer.tsx`.
```tsx
<h2 className="text-[26px] leading-tight font-semibold tracking-tight text-balance wrap-anywhere sm:text-[32px]">
  {say(`Hola, ${first}`, `Hello, ${first}`)}
</h2>
```
Avatar slot analog (L469-475): `PrivateAgentAvatar … className="size-11 text-lg"` → FogOrb takes this `size-11` place.

**Bilingual copy:** take `say: Say` as a prop (type from `today/language.ts` L3-6):
```ts
export type Say = (es: string, en: string) => string;
export function language(es: boolean): Say { return (a, b) => (es ? a : b); }
```
**Buttons/Spinner imports** (from `agent-empty-state.tsx` L10-12): `Button` from `@/components/ui/button`, `Spinner` from `@/components/ui/spinner`; icon `ArrowRight` from `lucide-react`. Status/alert lines: copy `role="status"` / `role="alert" className="… text-destructive"` from `agent-empty-state.tsx` L91-100. Touch targets: repo convention `max-lg:h-11` (agent-empty-state L127, L145).

`localStorage` "Ahora no" memory: follow `readHours` in `today.tsx` L52-58 (try/catch around `localStorage`, safe default):
```ts
function readHours(key: string) {
  try { const n = Number(localStorage.getItem(key)); if ([4, 12, 24, 48].includes(n)) return n; } catch {}
  return 24;
}
```
Key scope: Today already builds `scope = \`${me.organization.id}/${me.user.id}\`` (L62) → key `ocw.onboardingHero.later/${scope}`.

### `agent-empty-state.tsx` (modify `AgentHome`, L52-104)

Keep: `usePermissions` / `agentEmptyCase` / `useCreatePersonalBot` / `createRefusal` / `setRefused` and the `onSuccess` flow (refetch `agentKeys.personal`, invalidate `queryKeys.me`, toast, `router.push(agentChatPath(...))`) exactly:
```tsx
onSuccess: async (res) => {
  await Promise.all([
    qc.refetchQueries({ queryKey: agentKeys.personal }),
    qc.invalidateQueries({ queryKey: queryKeys.me }),
  ]);
  toast.success(`${res.agent.name} is ready`);
  router.push(agentChatPath(res.agent.id, res.dmId));
},
onError: (err) => { const why = createRefusal(err); if (why) setRefused(why); else setFailed(true); },
```
Change: L86 `<Today {...(which === "create" ? { createPersonal: run } : { unavailable: copy.body })} />` → pass `noAgent={{ case: which, status, start: run }}` (status from `create.isPending` / `failed` / offline via `isApiError`/`navigator.onLine`); drop the English-only `COPY` (L29-46) and the L87-96 status lines into the hero's bilingual copy. Leave `AgentUnavailable`, `AgentLoadError`, `SectionSkeleton` untouched.

### `today/today.tsx` (modify)

- Props L38-50: add `noAgent?: { case: AgentEmptyCase; status: …; start: () => void }`; keep `createPersonal`/`unavailable` as aliases during migration (UI-SPEC § 1.1).
- Typed path L322-342: keep the regex and the `confirm(…"¿Lo creo?"…)` step for typed input; its `createPersonal()` call becomes `noAgent.start()`. The button never routes through `send`.
- Hero L466-490: replace the `createPersonal && !lines.length` paragraph and the `unavailable` line with `<OnboardingHero say={say} first={first} … />` inside a fog panel; the column wrapper L443-447 (`data-testid="agent-today"`) becomes `relative isolate overflow-hidden` with `<FogBackground variant="hero" className="absolute inset-0 -z-10" />` first.
- Composer bar L559: `bg-background` → `bg-transparent` only in fog mode (`cn(...)`).
- Everything else (inbox, approvals, follow-ups, dialogue log) unchanged — regression trigger.

### `private-bot-chat-view.tsx` (subtle fog)

Mount point L786-792:
```tsx
<div ref={trayRef} data-chat-tray="" className={cn("min-w-0 shrink-0 pb-[max(env(safe-area-inset-bottom),12px)] …", inset)}>
```
Add `relative isolate` and, when `strip === "running"` (computed at L1059 from `interviewStripFor`/`useOnboarding` L1145), render `<FogBackground variant="subtle" className="absolute inset-0 -z-10" />` as first child. `stripNode` (L1059-1066) stays as is.

### `profile-card.tsx` / `profile-edit-dialog.tsx` / `text-file-adapter.ts`

Sections already derive from the contract (profile-card L175-178), so new sections render with no code change:
```tsx
const sections = PROFILE_SECTIONS.flatMap(({ key, heading }) => {
  const text = view.sections[key];
  return text ? [{ key, heading, text }] : [];
});
```
Fix the literals: profile-card L212 `"over the 4 KB limit"` → `` `over the ${MEMORY_LIMITS.profileBytes / 1024} KB limit` ``; text-file-adapter L632 `PROFILE_TOO_LARGE = "Profiles can be up to 4 KB…"` → use existing `PROFILE_LIMIT_KB` (L631); comment L626 and profile-edit-dialog L88 comment. Tests to update: `profile-card.test.tsx` L457, `text-file-adapter.test.ts` L433 ("of 4 KB"), L440-448 (2,049 × "é" → use 3,073), L547.

### `packages/contracts/src/memory.ts`

- L39 `profileBytes: 4_096` → `6_144` (update the doc comment above it).
- L531-539 `PROFILE_SECTIONS`: insert `people`, `howYouWrite`, `whenToReachYou` in D-03 order (`goals` moves to 5th; keys/headings unchanged).
- L616-627 `ProfileSections` strictObject: add the three keys with `ProfileSectionText`; update "seven" doc comment L613.
Tests: `memory.test.ts` L481-494 (order array), L519-521 (`600` × 10 sections exceeds 6,144? 10 × ~620 = ~6.2 KB, OK, but rename `seven`), `memory-growth.test.ts` L23 (`profileBytes: 4096`).

### `packages/contracts/src/onboarding.ts` L50-55

```ts
export const ONBOARDING_LIMITS = {
  /** At most six questions, one at a time, every one skippable (D-05). */
  maxQuestions: 6,
  maxTurns: 40,
```
→ 14 / 60, comments updated. Consumer: `apps/api/src/modules/agent/onboarding.ts` L460 (`row.turns >= ONBOARDING_LIMITS.maxTurns`, no change). Test: `onboarding.test.ts` L113-114.

### `apps/api/src/modules/skills/system/onboarding/SKILL.md` (rewrite)

Frontmatter to keep (L1-5), bump version:
```md
---
name: onboarding
description: Internal. How to run the getting-to-know-you interview.
version: 1
---
```
Keep the `person_context` field list paragraph (L18-23) and headings the test depends on: "Never ask" section (words health, pay, documents, passwords), "After Save" section (`ocw_skill_find`, `roleHint`, "Everyday work", "once", "launcher", "at most three first tasks" after `ocw_skill_find`, "outside content"), tool names in backticks (`ocw_profile_propose`, `ocw_ask`, `ocw_automation_propose`, `ocw_reminder_create`, `ocw_connector_find`), "one at a time", `importPath`, and all section headings in `PROFILE_SECTIONS` order.

**Skill text tests** live in `apps/api/src/modules/skills/loader.test.ts` L515-553 (`text("onboarding/SKILL.md")`, `section(onboarding, "…")`). Update: L524 `"at most six"` → new wording (e.g. "at most fourteen" or the ONBOARDING_LIMITS-based phrase), L528-540 heading order list → ten headings in the new order. Add asserts for the new steps (tools question first, `ocw_connect`, `ocw_task_start`, voice per channel, day-7 reminder offered) in the same style. Check `TURN_SKILL_TEXT_BYTES = 32_768` (bot-capabilities.ts L599) still fits the longer skill.

### API memory/profile consumers

All logic reads `MEMORY_LIMITS.profileBytes` (`files.ts` L121, L201; `profile.ts` L139; `profile-style.ts` L42; `person-context.ts` L217) — only comments change. Pattern for the refusal (profile.ts L139):
```ts
if (bytes > MEMORY_LIMITS.profileBytes) return { ok: false, code: "profile_too_large", bytes };
```
Integration tests with hard numbers to move to 6,144/6,145: `files.test.ts` L126-160, `profile.int.test.ts` L394-405, `outside-content.int.test.ts` L312, L354, L368; `profile-propose.int.test.ts` L215.

### Turn budget (person context + loadTurnMemory)

- `loadTurnMemory` (`apps/api/src/modules/bot-capabilities/memory.ts` L233) carries PROFILE.md via `forTurn` (L170-185) cut at `MEMORY_LIMITS.turnFileBytes` = 8,192 → a 6,144-byte profile fits; no change needed, add one test case (6 KiB profile not `truncated`) in `memory-growth-turn.int.test.ts` style.
- `person_context` (`person-context.ts` L217-228) carries `currentProfile` inside `TURN_PERSON_CONTEXT_BYTES = 8_192` (bot-capabilities.ts L601, checked L641); lists are popped while over the cap, "the profile stays". With a 6 KiB profile + JSON escaping, only ~2 KiB remain for units/projects/connectors: the planner must raise `TURN_PERSON_CONTEXT_BYTES` (e.g. 12_288) and check its OpenClaw mirror and `person-context.int.test.ts`.

### OpenClaw mirror (`apps/openclaw-channel`)

`agent-channel-protocol.ts` duplicates contracts by hand: L229 `profileBytes: 4_096` and L2580-2589 `PROFILE_SECTIONS` (doc "the seven sections") — update both identically; `plugin-contract.test.ts` L6862 asserts the mirror equals `@ocw/contracts` and L6894 builds a 500-char-per-section profile (10 × 500 ≈ 5.2 KB, may no longer exceed 6 KiB: adjust to keep the "too large" case). `profile-tool.ts` builds its JSON schema from `PROFILE_SECTIONS` (L161-168), no logic change; `profile-tool.test.ts` L141 checks keys order. Grep for any `TURN_PERSON_CONTEXT_BYTES` mirror there too.

### `docs/adr/0141-proactive-onboarding.md`

**Analog:** `docs/adr/0140-sessions-from-before-host-consent.md` (short current format: `# ADR-0140: …`, `**Status** Accepted. Amends [ADR-0085](…) for one case.`, `## Context`, `## Decision`, `## Consequences`). Use "Supersedes parts of [ADR-0062](0062-….md) § 1 and § 2" in the Status line. Never edit 0062.

## Shared Patterns

### Bilingual copy (`say`/`speak`)
**Source:** `apps/web/components/agent/today/language.ts` L3-6; usage `today.tsx` L289-291. All hero words go through `say(es, en)`; skill-facing card copy stays English (profile card).

### Web component tests
**Source:** `apps/web/components/agent/onboarding/interview.test.tsx` L1-60: `renderToStaticMarkup` in node (no DOM, no testing-library), real `QueryClient` with `retry: false`, `vi.mock("@/lib/api")`, `vi.mock("sonner")`, and a `Button` mock that records props by `data-testid` so a test calls `control("onboarding-start").onClick()`. Vitest project `web` in root `vitest.config.ts` L70-78 (`apps/web/**/*.test.{ts,tsx}`, `environment: "node"`).
Commands: `pnpm vitest run --project web apps/web/components/agent/onboarding`, `pnpm vitest run --project unit packages/contracts/src/memory.test.ts`, `pnpm vitest run apps/api/src/modules/skills/loader.test.ts`, `pnpm --filter <openclaw-channel pkg> test` (script `vitest run --root . src`), API int tests via `pnpm test:integration -- <path>` (real PostgreSQL), then `pnpm verify:changed`.

### Single source of limits
Every consumer reads `MEMORY_LIMITS.profileBytes` / `PROFILE_SECTIONS` / `ONBOARDING_LIMITS` from `@ocw/contracts`; only the OpenClaw protocol mirror is a hand copy guarded by `plugin-contract.test.ts`. Never introduce a new literal "6 KB" in `apps/web`.

### Reduced motion
**Source:** `globals.css` L328-334 (`@media (prefers-reduced-motion: reduce)`), Tailwind `motion-reduce:` variants for the panel enter.

## No Analog Found

| File | Role | Reason |
|---|---|---|
| `fog-contrast.test.ts` | pure test | No existing oklch → sRGB contrast helper in the repo; implement the conversion in the test (or a tiny `lib/` util) per UI-SPEC § 2.5. |

## Metadata

**Analog search scope:** `apps/web/{components/agent,components/chat,lib,app}`, `packages/contracts/src`, `apps/api/src/modules/{skills,memory,agent,agent-channel,bot-capabilities}`, `apps/openclaw-channel/src`, `docs/adr`, `vitest.config.ts`
**Files scanned:** ~30
**Pattern extraction date:** 2026-12-28
