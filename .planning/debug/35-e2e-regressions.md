---
status: awaiting_human_verify
trigger: "Investigate and fix e2e regressions on branch t3/proactive-agent-onboarding: personal-whatsapp Save (1) missing; bot-connector-account:342 Holded row missing; bot-capabilities:129 ocw_skill_find; memory-growth mobile alone"
created: 2026-12-29T00:00:00Z
updated: 2026-12-29T10:20:00Z
---

## Current Focus

bug_class: Heisenbug (item 1, timing race between two client loads); Bohrbug (items 2, 3: stale locator / stale expectation)
hypothesis: |
  H1 (item 1): ChatPicker renders the server's `filter=all` rows (one request) before the baseline (`GET /me/whatsapp`
  then `GET chats?filter=chosen`, two sequential requests) is known; the saved chats show unticked, Playwright's
  uncheck() sees "unchecked" and returns at once, then the baseline lands and sets chosen = 2 -> the button reads
  "Save (2)" (disabled), never "Save (1)".
  H2 (item 2): openHoldedSheet filters tool-source by getByText("Holded", {exact:true}); since 676090a01 (Dec 23,
  upstream) the name span also holds an sr-only "MCP server", so no element's text is exactly "Holded".
  H3 (item 3): the owner-turn list now carries ocw_skill_find (36b418921, 07.45-18).
reasoning_checkpoint:
  hypothesis: "ChatPicker lists the server's rows before the saved set is read; a saved chat reads unticked, uncheck() is a no-op, the baseline then sets chosen=2, so the button reads Save (2), never Save (1)"
  confirming_evidence:
    - "dbg1d, baseline delayed 600 ms: right after uncheck checked=false Save (0); 2.5 s later checked=true Save (2); Save (1) never appears (both projects)"
    - "dbg1b response order: filter=all 46-58 ms, filter=chosen 58-73 ms (rows always first)"
  falsification_test: "with the fix (rows only once the baseline is read), the same 600 ms delay must pass; if it still fails, H1 is wrong"
  fix_rationale: "listedRows(!!base, ...) shows the spinner until the saved set is known, so no row can read unticked and no early tick is lost; the spec's uncheck then waits for a row that is already correct"
  blind_spots: "a conflict review reload (loadBase again while base is set) can still replace a tick made during it; out of scope"
  candidate_causes:
    - "code: picker race (confirmed)"
    - "environment: machine load stretching the two-request baseline (the trigger, not a cause on its own)"
    - "data/fixtures: 35-21 skip->endInterview change (eliminated: personalBot already ended it; the page is reached and Connected)"
  and_gate: "yes: the race (code) AND a slow baseline (environment) together; the code side is the only one we can fix"
test: done (dbg1e 4/4, dbg2 B, dbg3 7/7)
expecting: n/a
next_action: coordinator / Víctor confirms; then archive to resolved/ and add the knowledge-base entry. Item 4's five
  remaining memory-growth failures are open for their owner (not root-caused here).

## Symptoms

expected: |
  1. personal-whatsapp.spec.ts: after unchecking "Fixture chat" on the WhatsApp page picker, the "Save (1)" button appears and opens the "Remove 1 chats?" confirm.
  2. bot-connector-account.spec.ts:342: the team bot Finanzas sheet lists a "Holded" tool-source row with Details.
  3. bot-capabilities.spec.ts:129: the expected `[turn tools: ...]` list matches what an owner private turn is offered.
  4. memory-growth specs pass on mobile.
actual: |
  1. Both projects (desktop, mobile) fail at spec line ~320: Save (1) never found.
  2. The Holded row never appears; the untimed click waits the full 300 s test timeout.
  3. The expected list lacks ocw_skill_find (both projects).
  4. Mobile fails nearly everything after the desktop pass in the same database.
errors: "locator button 'Save (1)' not found; tool-source filter Holded -> tool-source-details click hangs until test timeout"
reproduction: "scripts/e2e-isolated.sh on messaging profile (personal-whatsapp) / ordinary stack (bot-connector-account, bot-capabilities, memory-growth)"
started: "personal-whatsapp passed 12/12 at 34-21 (after d5e3e58bb); the others were reported by 35-16 / 35-21"

## Eliminated

- hypothesis: item 1 comes from 35-21's change to the fixtures (skipInterview -> endInterview) or from the 35-19 interview gate
  evidence: personalBot already ends the interview (35-22), and every step up to the picker passes, including the page's Connected pill. The failure reproduces only when the picker's baseline is delayed, and it passes otherwise on the same build (dbg1b, dbg1d)
  timestamp: 2026-12-29T09:40Z

- hypothesis: item 2's Holded source is really missing, for example not granted to Finanzas any more
  evidence: the bounded data-source locator finds it and the whole test 342 passes on both projects (dbg2 B)
  timestamp: 2026-12-29T09:55Z

- hypothesis: item 4's mobile failures are only the desktop pass's leftover state
  evidence: partly wrong. Mobile alone passes 21 of 26, but night:37, night:74 and three work cases still fail, the same cases that failed on desktop
  timestamp: 2026-12-29T09:55Z

## Evidence

- timestamp: 2026-12-29T08:00Z
  checked: knowledge-base.md for whatsapp / picker / holded / skill_find / memory-growth
  found: no match
  implication: no known pattern; open investigation

- timestamp: 2026-12-29T08:05Z
  checked: git diff d5e3e58bb..HEAD on apps/web/components/messaging, e2e/tests/personal-whatsapp.spec.ts, web ui primitives, personal-state.ts, personal-scope.ts
  found: |
    No change to any messaging web file, the spec, Dialog/Sheet/Button, the status route or listChats. Changed:
    e2e/support/personal-whatsapp.ts (skipInterview -> endInterview), messaging-profiles.ts (personalBot ends the
    interview; consent text), API review fixes (pairing, retention, ingest window, send, settings resume).
  implication: the picker's code is the same as at 34-21; the change is timing or something around the page

- timestamp: 2026-12-29T08:10Z
  checked: apps/web/components/messaging/personal/chat-picker.tsx ChatPicker + useChats
  found: |
    Rows render from useChats (`filter=all`, one GET) as soon as they arrive, while `chosen` stays an empty Set until
    loadBaseline finishes (GET /me/whatsapp, then GET chats?filter=chosen, sequential). `loading` only shows the
    spinner when rows.length === 0. A tick made before the baseline lands is overwritten by setChosen(next.chosen).
  implication: real product race: saved chats show unticked for a moment and an early toggle is silently lost; a
    Playwright uncheck() in that window is a no-op (it returns at once when the box already reads unchecked)

- timestamp: 2026-12-29T08:20Z
  checked: apps/web/components/bots/tools-section.tsx (blame) and e2e/tests/bot-connector-account.spec.ts openHoldedSheet
  found: |
    676090a01 (2026-12-23, upstream "collapse MCP tool lists", in the 0.7.5-staging releases before phase 33 started
    on 2026-12-28) put `<span className="sr-only">MCP server</span>` inside the source-name span. openHoldedSheet still
    filters `tool-source` with `has: getByText("Holded", { exact: true })`; 676090a01 edited other lines of this spec
    but not this locator. Other specs (mcp-servers, approval-consent, bots-real-cell) use `[data-source="<name>"]`.
  implication: H2 likely; pre-existing, not ours. To confirm from the run's error-context snapshot.

- timestamp: 2026-12-29T08:25Z
  checked: turn-policy.ts bootstrap block (36b418921) and permissions.ts STANDARD grains
  found: |
    ocw_skill_find is pushed when personalOwner && scopeKind === "dm" && the human holds skill.use; skill.use is in
    STANDARD (so developer Sam has it). The fake cell sorts turn.tools, so it lands between ocw_skill_draft and
    ocw_skill_read. Both expected lists in bot-capabilities (lines 191, 329) lack it.
  implication: H3 likely; to confirm the exact list from the real reply in the run

- timestamp: 2026-12-29T08:58Z
  checked: minimal Playwright reproduction (page.setContent) of the tool-source header, before and after 676090a01
  found: |
    old markup: getByTestId("tool-source").filter({ has: getByText("Holded", { exact: true }) }) -> 1,
    [data-source=Holded] -> 1. New markup (name + sr-only "MCP server" in one span): exact filter -> 0, data-source -> 1.
  implication: H2 CONFIRMED (mechanism): the locator resolves to nothing, so the untimed click waits for the whole
    300 s test timeout. Pre-existing (676090a01, upstream 2026-12-23), not phase 33/34/35.

- timestamp: 2026-12-29T09:07Z
  checked: first messaging diag run (dbg1)
  found: |
    The isolated web build failed type-checking: my RED unit test (chat-picker.test.tsx importing a not-yet-existing
    `listedRows`) is part of `next build`'s type check. Reverted the test at once (copy kept in the scratchpad); the
    stack was torn down (0 ocw-msg-47 containers).
  implication: in this shared tree a RED web test must never sit on disk while any build can start; the test and the
    fix go in together, after the diag build

- timestamp: 2026-12-29T09:35Z
  checked: messaging diag rerun (dbg1b, block 47, instrumented copy that waits for the checkbox, then logs)
  found: |
    2/2 passed. Responses after opening the picker: desktop `chats?filter=all` 58 ms, status 61 ms (x2),
    `chats?filter=chosen` 73 ms; mobile 46 / 49 / 58 ms. The extra waitFor + isChecked round trips put the uncheck at
    76 ms, after the baseline: A checked=true "Save (2)", B checked=false "Save (1)".
  implication: the order is as H1 says (rows ~15 ms before the baseline), and the window is narrow: the
    instrumentation itself closed it. Not yet proof that this window is what failed in 35-21's run. Next: a falsification
    run that delays only `filter=chosen` by 600 ms (a loaded machine), plus the unmodified spec.

- timestamp: 2026-12-29T09:40Z
  checked: falsification run dbg1d (pre-fix build): instrumented copy with `page.route` delaying only
    `/me/whatsapp/chats?filter=chosen` by 600 ms, the spec's own `uncheck()`, then logs; plus the unmodified spec
  found: |
    Delayed copy, both projects: right after uncheck() B checked=false save=["Save (0)"] (the box read unticked, so
    uncheck() was a no-op); 2.5 s later C checked=true save=["Save (2)"]; `Save (1)` never appears -> TimeoutError at
    the same step 35-21 reported. The unmodified spec passed 2/2 in the same run (unloaded timing).
  implication: H1 CONFIRMED. A Heisenbug: the spec fails whenever the baseline answers after the spec reaches the
    checkbox (a loaded machine, as in 35-21's 0/2), passes otherwise (34-21's 12/12, this run's 2/2). Cause is the
    picker's own race from phase 34 (chat-picker.tsx unchanged since d5e3e58bb); no phase 35 change is involved.

- timestamp: 2026-12-29T09:55Z
  checked: ordinary stack dbg2, part A: the six memory-growth specs, mobile project only, on a fresh database
  found: |
    21 passed, 5 failed (7.0 min). Failing: night:37 (the "Weekly journal" heading is not focused for a missing
    week), night:74 (the message toolbar stays hidden after hover; this test opens a desktop context on both
    projects), work:60 save and reopen and work:148 publish (session status `host_offline`, never `completed`).
  implication: most of 35-21's mobile failures were the desktop pass's leftover state. The five left are the same
    failures 35-21 saw on desktop, so they do not depend on that state. Since the staging base (e41ee7885), the only
    branch commit that touches these specs, their helpers, the memory viewer or the message actions is 17afc1212,
    which removed a skip call that did nothing. The guided tour cannot start here: it starts only after the stage sees
    running -> done. Pre-existing as far as the history shows; not root-caused (out of scope).

- timestamp: 2026-12-29T09:55Z
  checked: dbg2 part B: bot-capabilities + bot-connector-account, desktop + mobile, with the H2 and H3 spec fixes
  found: |
    bot-capabilities 4/4 passed (both tests, both projects, the lists now include ocw_skill_find). This also
    clears up 35-21's report: test 237 lacked ocw_skill_find too, so it could not pass while 129 failed. In serial
    mode 237 was skipped. bot-connector-account:342 passed on both projects (H2 fix). :448 failed on both:
    `relation "app.connector_bot_connections" does not exist` (the spec's superuser read). :515 did not run (serial).
  implication: H3 CONFIRMED. H2 CONFIRMED. A second stale spec piece, hidden until now behind the 342 timeout:
    migration 20261222190000_connector_accounts_contract (2026-12-22, upstream) dropped connector_bot_connections.
    A bot's fixed account is now an app.connector_accounts row with custody 'bot' (same pending/connected/
    needs_reconnect statuses, secret_id, the same delete-on-disconnect and on-server-delete rules in
    connectors/bot-accounts.ts). Pre-existing, not ours.

- timestamp: 2026-12-29T09:58Z
  checked: messaging verification dbg1e (fixed build): the delayed copy (600 ms on filter=chosen, the spec's plain uncheck) + the updated spec
  found: 4/4 passed. Delayed copy: uncheck at about 850 ms, after the rows appeared, then "Save (1)"
  implication: fix verified. Without it, the same delay fails (dbg1d). With it, it passes.

## Resolution

root_cause: |
  1. personal-whatsapp.spec.ts:320 "Save (1)" (phase 34 code, ours; latent since the picker was written, not caused by
     phase 35): ChatPicker rendered the server's `filter=all` rows (one GET) before its baseline (GET status, then GET
     `filter=chosen`) was read, with `chosen` still empty. For that moment the saved chats read unticked, and a tick
     made then was overwritten by `setChosen(baseline)`. Playwright's uncheck() returns at once on an unticked box.
     When the baseline answered after the spec reached the checkbox (a loaded machine), the button read "Save (0)",
     then "Save (2)", and never "Save (1)". AND-gate: code race + slow baseline; only the code side is fixable.
  2. bot-connector-account.spec.ts:342 (pre-existing, upstream): 676090a01 (2026-12-23) put an sr-only "MCP server"
     inside the tool source's name span, so `getByText("Holded", { exact: true })` matches nothing. The untimed click
     waited out the 300 s test timeout. Behind it, :448 and :515 read `app.connector_bot_connections`, which
     migration 20261222190000 (2026-12-22, upstream) dropped. A bot's fixed account is now a custody 'bot' row of
     app.connector_accounts.
  3. bot-capabilities.spec.ts:129 and :238 (pre-existing spec staleness): since 07.45-18 (36b418921, before phase 33)
     a personal agent's private owner turn offers ocw_skill_find when its human holds skill.use. Both expected lists
     lacked it.
  4. memory-growth mobile alone: 21/26 pass. night:37, night:74, work save/reopen/publish fail as on desktop, so the
     desktop pass's leftover state does not explain them. No branch commit touches them beyond 17afc1212's no-op;
     pre-existing as far as history shows, not root-caused.
fix: |
  1. chat-picker.tsx: `listedRows(baselineRead, ...)`, so the list shows its spinner until the saved set is read.
     personal-whatsapp.spec asserts both saved chats read ticked before it unticks one. (1e90d7864)
  2. openHoldedSheet uses `[data-testid="tool-source"][data-source="Holded"]` and `click(WAIT)` (30 s). botRows and
     the post-delete count read app.connector_accounts where custody = 'bot'. (ffae8db28)
  3. Both expected [turn tools] lists include ocw_skill_find. (6a696510d)
  4. none (report only)
verification: |
  signal_repro: dbg1d (old build, filter=chosen +600 ms): fails at exactly the reported step on desktop and mobile;
    unmodified spec 2/2 in the same run (timing dependent)
  signal_fixed: dbg1e (fixed build): the same delayed copy and the updated spec 4/4 (desktop + mobile)
  signal_unit: chat-picker.test.tsx new case RED ("listedRows is not a function"), then GREEN; messaging/personal
    suite 108/108; apps/web tsc clean; e2e tsc clean; biome clean on every touched file
  signal_items_2_3: dbg2 B bot-capabilities 4/4, bot-connector-account:342 2/2; dbg3 bot-connector-account 3/3 on
    each project (7/7 with setup)
  guardrail_verdict: accepted (item 1: product change is additive, not deletion-only; the bug returns without it)
  oracle_type: specified (the button label and the ticked state the UI-SPEC picker defines)
  not_run: pnpm verify, pnpm guard, CI; memory-growth on desktop; mcp-servers.spec.ts:493/1023 and connectors.spec.ts:808
    still write the dropped connector_connections / connector_org_connections tables (same staleness, not run)
files_changed:
  - apps/web/components/messaging/personal/chat-picker.tsx
  - apps/web/components/messaging/personal/chat-picker.test.tsx
  - e2e/tests/personal-whatsapp.spec.ts
  - e2e/tests/bot-connector-account.spec.ts
  - e2e/tests/bot-capabilities.spec.ts
