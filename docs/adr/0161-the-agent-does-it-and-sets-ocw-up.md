# ADR-0161: the agent does it itself, researches first and sets OCW up from the chat

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

Three complaints came up in the review of 2026-12-28:

1. The agent told people to install things, run commands and carry text between two AIs, although it has a computer, a
   browser and access to their coding sessions.
2. Asked to "program this", it started writing at once. It did not look at where the result would run or what it was for.
3. Asked "can you set up Human resources?", it answered with steps. No tool changed settings, and the guidance gave it a
   text line for the person to press ("Proposal: Set vacation to [number] days").

A generic tool that calls any route would solve the third at once and would also let one sentence, or one hostile email,
reach every permission in the product.

## Decision

### One settings tool with a closed list

`ocw_settings` is offered only in a private turn of a personal agent with its owner. It has two actions:

- `read` returns one area (`hr`, `me` or `company`): the current values, what is still missing, whether this person may
  change it, who can when they may not, and the operations with the fields each takes. The operations travel in the
  answer and not in the tool's schema, so new ones cost no prompt space on other turns. A list that is cut (people,
  channels) says so, and `search` finds the rest by name. Without the module (`hr.read`), the read says nothing of it.
- `change` proposes 1 to 10 changes of one area.

Every operation is named in `packages/contracts/src/agent-settings.ts` with a strict shape. Each one runs **the function
the settings screen's own route calls**, as the person who asked, with their rights decided again and the same audit
events. Where a route held its write inline, the write moved to a function that both use. There is no operation that takes
a route, a table or a field name.

Human resources is complete from nothing: setup, settings, groups, calendars and holidays, time off, payment routes and
the workers channel. `me` covers notifications and pause, the daily summary, muted notices, time zone and dictation
language. `company` covers web search in AI chats and two Work Zone defaults that restrict nothing.

### The card is a dry run

A proposal applies the changes inside a savepoint that is always undone, and compares the settings read before and after.
That difference, "before → after" per value, is what the card shows. So the card cannot claim less than the change does,
side effects included, and a change that could not be applied is refused at once with its reason. Values that are only a
name are compared by their id, so a change between two people or routes with the same name is never hidden.

The proposal is stored in `settings_proposals` (row security plus a restrictive owner-only policy) and decided through the
approval primitive of ADR-0023 as `settings.change`: only by the person who asked, private, for 24 hours, bound to the
hash of the exact changes and rows. On approval the changes run once more, over locked settings for `hr` and `company`,
and are kept only if the difference is still the one on the card. If not, nothing is applied and the agent is told that
the settings changed (`settings_changed`).

### The person's own words are the approval

When the person already asked for the change in the chat, there is no card to accept. The mechanism is the one of
ADR-0150: the model judges what they meant, and the server proves the message is theirs. The card stays as the receipt.
`settings.change` adds what is particular to a setting:

- **Their own settings (`me`).** Asking is enough.
- **Human resources and the company.** Each figure, date, time, name and text the change sets must appear in what the
  person wrote, or in a draft the agent showed them and they answered. Otherwise the card waits and says so (`values`).
  The comparison is with ways of writing one value ("6 January", "06/01"), never with phrases. A figure must stand
  whole: the 5 of "2.5" or of a date is not a 5. A calendar that starts or stops counting must be named,
  unless it is the only one. A choice such as on or off, no carry over, and which existing group or calendar an edit is
  about, leave no text to compare. Those stay with the model's judgement, and the receipt shows them.
- **Who is paid and how.** The card is always shown, even when they wrote every value: payment routes and commissions; a
  group's currency, route, working week, time policy and ladder; a new group; the exchange rate alert; when clock data
  starts to count; the minimum day; and leave that reduces the month. The starting structure (`preset A`) creates routes
  and groups, so it asks too. One such change in a proposal keeps all of it on the card.
- **A yes to the waiting card** in the chat applies it, payments included. Once outside content has reached the chat, a
  change of pay needs the tap.

Nothing is relaxed about rights: the change still runs as the person, and is refused when their screen would refuse it.

### Outside content never decides a setting

The tool refuses in a turn that has read outside content, in the cell and again in the API. Roles, permissions,
invitations, credentials, keys, sharing, billing, model policy, sandbox rules and approval policies have no operation. The
agent's own capabilities do not have one either, so it cannot widen its own reach.

### Two rules in the guidance

`autonomy-guidance.ts` adds to private owner turns, naming only the tools of that turn:

- **It does the work.** No steps, commands or text to carry elsewhere when a tool can do it. The person keeps decisions,
  sign-ins, payments and facts nobody else knows.
- **It researches before it builds**: the purpose, the place it will run and current documentation or a ready-made
  solution. Then it builds and tests. It skips this for a small or obvious change.

The two vacation proposal lines are gone, because the tool replaces them. A Spanish evaluation
(`apps/openclaw-channel/src/eval/does-it`) measures these rules. It is opt-in and never part of the tests.

### Creating an account on a website

`create-an-account` joins the built-in catalog (ADR-0131), in the Everyday work pack. It uses the bot's browser, the
sign-in card for passwords and codes, and the person's connected mailbox for the verification email. It works only when the
person asks, for one account per service with their real details. It stops at a captcha, an identity check, a payment or
terms that bind the person. It adds no tool and no permission.

## Consequences

- One more tool on private owner turns: after `ocw_approval_answer` (ADR-0150), the platform reserve goes to 71 and the
  tool catalog limit to 57 of 128.
- A value said in a way the server cannot match ("twenty-three", "half past five") costs one card.
- A new setting is added by naming an operation and calling the function its screen uses. Without a shared function there
  is no operation.
- A dry run executes the real write, so an operation may only write to the database and queue after-commit work. One that
  calls an outside service during the write cannot be added this way.
- Each approval re-runs the change, so two people who edit the same area at once see "propose again" and never a silent
  overwrite.
- Settings that are not in the list keep their screens. The agent says so and names the page.
