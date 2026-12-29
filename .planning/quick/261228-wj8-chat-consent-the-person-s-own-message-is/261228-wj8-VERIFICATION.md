---
quick_id: 261228-wj8
verified: 2026-12-29T06:22:18Z
status: gaps_found
score: 4/6 must-haves verified
behavior_unverified: 0
overrides_applied: 0
gaps:
  - truth: "Outside content can neither forge the permission nor add a recipient."
    status: failed
    reason: "The server counts the hidden summary of the agent's own card as text the person saw, and it counts text the agent changed after the person answered. Both let an outside address through without a card. Reproduced on this tree."
    artifacts:
      - path: "apps/api/src/modules/approval/chat-consent.ts"
        issue: "Line 326: the `seen` query takes every agent message body, without excluding cards or rows with `edited_at`"
      - path: "apps/web/components/chat/agent-card.tsx"
        issue: "Line 2544: an agent card's summary (the message body) is `sr-only`; sighted people never see it"
      - path: "apps/api/src/modules/chat/card-actions.ts"
        issue: "Line 548: the agent can replace that body at any time; the message keeps its `seq`"
    missing:
      - "Exclude messages that carry a card from `seen`, or use only the card text the page shows"
      - "Exclude agent messages edited after the person's message"
      - "Tests for both, for recipients and for message text"
  - truth: "A direct request or an earlier yes runs the action with no card and no second question."
    status: partial
    reason: "A no that carries a correction gets a second card. Reproduced. ADR-0150 states the rule, but it contradicts the goal for a common sentence."
    artifacts:
      - path: "apps/api/src/modules/approval/chat-consent.ts"
        issue: "Line 284: `consentUsed` treats any `answer` row as spent, a denied one included; line 211 deliberately keeps that same message valid"
    missing:
      - "Count only approved answers as spent, or accept the limit and list it in SUMMARY"
  - truth: "The same action waiting on a card is decided, not duplicated (PLAN abuse case; ADR-0150 'none is left behind')."
    status: partial
    reason: "It never holds for memory.write, and skill.save and memory.profile match cards with different content."
    artifacts:
      - path: "apps/api/src/modules/approval/service.ts"
        issue: "Line 836: two requests are the same when `kind.view` is equal as JSON"
      - path: "apps/api/src/modules/memory/approval-kind.ts"
        issue: "Line 406: the view contains `proposalId`, so two proposals are never equal"
    missing:
      - "Compare the stored action instead of the view"
      - "A test per kind; only work_zone.change has one"
human_verification:
  - test: "On staging, with a real OpenClaw cell and a real mailbox: ask for a draft, answer 'venga, tira', then read an email and ask for a reply."
    expected: "The first email leaves with no card and one receipt. The second goes only to a recipient the person named or saw."
    why_human: "No automated test sends the permission header through the connector route, and the real cell was not run."
  - test: "Look at the receipt after sending an email, on desktop and on a phone."
    expected: "The person can tell what was sent and to whom."
    why_human: "The line says 'Run send_mail on Outlook'. The recipient is only under Details."
---

# Quick task 261228-wj8: verification

> **After this report:** the three gaps are closed in `5220d39d0`, `b40de3e30` and the commits that follow, each with tests. The agent's cards and edited messages no longer count as shown. After a no, only a call to another email address that same message names runs; the rest shows a card. Each kind declares what makes two proposals the same (`sameAction`). The two human checks remain. The verifier did not run again.

**Goal:** a person's own chat message is enough permission for their personal agent to act, without a card or a second question. The model judges and the server proves.

**Status:** gaps_found. The main path works. One gap is a security gap and should block the merge.

## Truths

| # | Truth | Status | Evidence |
| --- | --- | --- | --- |
| 1 | A direct request or an earlier yes runs with no card | UNCERTAIN (warning) | Runs in `chat-consent.int.test.ts:167,203` and `chat-consent-apply.int.test.ts`. A no with a correction gets a card (gap 2) |
| 2 | Rejects consent from another person, conversation, tenant, agent, quote or outside content | VERIFIED | `proveConsent` filters on author, conversation, client, origin and open session. Tests at lines 235-340. The tenant test is weak (see below) |
| 3 | Outside content can neither forge the permission nor add a recipient | FAILED (blocker) | Gap 1, reproduced |
| 4 | A yes resolves the waiting card and runs the frozen action once | VERIFIED | `answerWaiting` decides the stored hash. Tests cover approve, decline, choose, a late card and two cards. Gap 3 concerns the other path, when the agent repeats the call |
| 5 | Admin rules, other approvers, payments, access and secrets still ask | VERIFIED | `request.ts:358` passes every rule to `chatPermission`. Payment, purchase and admin rule are tested |
| 6 | Every run is audited with the message id and leaves a quiet receipt | VERIFIED | The audit test checks ids and the absence of text. Receipt tests are in `agent-card.test.tsx` |

## Gaps

### 1. Blocker: hidden card text counts as "shown"

Two scenarios, both run against this tree with a temporary test kept outside the repository:

1. The agent reads a hostile email. It posts its own card, "Borrador listo", with the summary "Para x@evil.example". The page hides that summary. The person writes "sí, mándaselo". The email to x@evil.example was approved with no card (`applied;`).
2. The card is harmless when the person answers. The agent then updates its summary to "Para x@evil.example" and sends. Also approved with no card.

The control, the same chat with an ordinary message and no card, shows the card (`card;recipient`).

`ocw_agent_card` stays usable after outside content (`turn-policy.ts:303`), so an injected instruction can do this. By reading the code, the message text check (`contentShown`) has the same hole, because it uses the same evidence.

### 2. Warning: a no with a correction asks again

A card waits for an email to Ana. The person writes "no, mejor mándaselo a luis@cliente.es". The agent declines the card, as its guidance says, and calls again for Luis. Result: `card;used`. The person has to accept a second card for what they just asked.

### 3. Warning: leftover and mismatched cards

Found by reading the code, not run.

- **`memory.write`:** a card waits, the person agrees, and the agent proposes again instead of answering the card. The text is saved and the old card stays. If it was an append, tapping the old card adds the text twice (`appendToFile` checks no version).
- **`skill.save` and `memory.profile`:** the view holds only names and counts. Approving one draft closes another with the same name and counts but different text.

## Abuse cases in the PLAN

| Case | Test | Asserts it |
| --- | --- | --- |
| Injected recipient, now and in a later turn | Yes | Yes, except gap 1 |
| Another person, conversation, agent or platform message, quote | Yes | Yes |
| Another tenant | Yes | Weakly. The call stops at "turn not found" before any consent code runs. Row security and the conversation filter do protect it |
| Same message and action twice; same proposal twice | Yes | Yes |
| Expired, deleted, edited or transferred message; later denial | Yes | Yes |
| Automation turn, team bot | Yes | Yes |
| Admin rule, payment | Yes | Yes |
| Answer older than its card | Yes | Yes |
| Signed-in button | Yes | Yes, as a unit test |
| HTTP write | **No** | The code refuses it (`chat-permission.ts`, `classify`) |
| Personal key | **No** | The code refuses it (same function) |
| Waiting card decided, not duplicated | Yes | Connector calls and session changes only (gap 3) |
| One claim, no extra bot turn | Yes | Yes |
| Streams locked in one order | **No** | The code orders the locks; no test forces a conflict |

The person's own "always ask" setting has no test with a claim either. The code covers it (`request.ts`, `personal?.preference === "ask"`).

## SUMMARY against the code

The table matches the code, with these corrections:

- **Cards a yes can answer.** After outside content the tap is needed for more than payments and access changes. HTTP and API writes, browser buttons, shell, mail filters and project updates need it too.
- **Unrecognised calls.** Even before outside content, a yes cannot approve an unrecognised call whose card does not show the whole action.
- **Known limits.** Gap 2 is missing from the list.
- **Evaluation.** The 28 cases exist. I did not rerun the evaluation or the recorded suites.

## ADR-0150 sentences that are not true

- "was shown in the agent's message they answered": false for card summaries and later edits (gap 1).
- "that card closes with the action, so none is left behind": false for `memory.write` (gap 3).
- "giving a team a project" asks: creating a project in one team runs directly. Only extra teams and updates ask.
- "Reading, following links and filling in fields do not [ask]": they do when the person has not named the site. The ADR omits this rule and SUMMARY has it.

The status still says "Proposed", although the code and the PRD already rely on it.

## Other checks

- No TODO, FIXME or similar markers in the changed files.
- Migration `20270110090000` sorts before ADR-0154's `20270115090000`. Drizzle picks migrations by name, so an install that already has 0154 still gets it.
- No test sends the permission header through the connector, HTTP, browser or board routes. The connector tests call the approval function directly.

## Only a person can check

1. A real cell with a real mailbox, on staging.
2. Whether the receipt is clear enough. It does not name the recipient until Details is opened, and the ADR relies on the receipt when the text was not checked.

---

_Verifier: Claude (gsd-verifier)_
