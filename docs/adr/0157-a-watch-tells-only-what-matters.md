# ADR-0157 · A watch looks at your accounts and tells you only what matters

**Status** Accepted. Extends [ADR-0028](0028-automations-and-job-scheduler.md) and [ADR-0137](0137-connected-services-on-scheduled-runs.md).

**Date** 2026-12-29

## Context

In the meeting of 2026-12-28 people asked for an agent that speaks first: "you have this mail from so-and-so", a summary
every morning, and whether projects and orders are on time. The parts existed and did not add up to that:

- The private-chat guidance turned "tell me about important mail" into a written "Propuesta: Vigila …" line. It never
  reached `ocw_automation_propose`, so nothing became active.
- A run that ended in silence was a failure, and three paused the automation. Each run also opened its own chat. An
  hourly check was therefore either noise or a fault.
- A run knew nothing of the earlier ones: no "already told", no daily cap, quiet hours or grouping.
- One lost account failed the whole run.
- Pulse (`modules/background`) looks again at open follow-ups. It never reads a connected account.

## Decision

**A watch is an ordinary automation with `watch` settings**, not a second scheduler. It is a repeating schedule of a
person's own agent, run as that person, with `alertsPerDay` (0 to 20, default 5), an optional `summaryAt` and optional
`quiet` hours, all in the schedule's zone. OpenClaw's cron and heartbeat stay off. It uses the bot's own model and its
daily limit. The run limit follows the schedule, and a watch that plans more checks a day than its agent has turns is
refused. When the turns of the day run out the watch skips its checks, says so once and goes on the next day.

**The model reports and the API decides.** A check ends with one `ocw_watch_report`: items with their id at the
source, a title, why it matters and whether it is urgent, plus its status when it is something that changes, and the
services it could not read. The API drops what was already told (a keyed hash per item, 180 days) unless its status is
another one now: an order told as due on Friday is told again once it is cancelled. It sends one message per check at
most, and keeps for the summary what is minor, over the cap or in quiet hours. Without a summary the agent is asked to
report only what is worth an interruption, and all it reports is told: nothing else would ever carry it. An empty
report ends the run in silence and is a success. A run without a report is a failure, never "nothing new": three pause
the watch and its owner is told, at most once a day. The last run of a watch that ends tells all that was waiting. A
summary missed while the server was down is written when it comes back.

**One chat and one card per watch.** Checks add nothing there unless there is something to say. Every check starts in
its own model session and without the chat's history, so what one mail said never reaches the next check.

**It only reads.** The turn is offered read tools of the owner's connected services and the report, nothing else. A tool
without a read-only declaration, or that a rule says must ask first, is not offered: nobody is there to be asked. Any
other post from that turn is refused by the API and dropped by the plugin, and a message written while it looks waits
for its own turn.

**A missing or expired account is said once**, with how to fix it, until a check where everything worked. The other
accounts go on. The API compares what the agent says with its own record of the turn's calls, so a service that failed
is said also when the agent does not name it: at once when it needs a sign-in, at the second check in a row when it
did not answer. One lost while the watch must stay silent is said afterwards. Checks post no connect card. The first
check after the repair looks from before the account was lost, up to seven days.

**What it tells is outside content.** Its chat is marked as such from its first message, so a turn there never proposes
new work. Two changes stay possible in that chat because they carry no text: pausing the watch, and its alerts, summary
and quiet hours. Both are an approval card. Instructions change in the direct chat or in the editor.

**Permission follows [ADR-0150](0150-permission-given-in-the-chat.md).** Starting is an `automation.create` request and
changing an `automation.change` one, both bound to the settings by their hash. In the direct chat the person's own words
decide them, so asking for a watch starts it and leaves a receipt. A card appears where that ADR still asks: after
outside content, which includes the chat where the watch reports. The run itself has nobody present and no permission to
use.

## Consequences

- Asking takes one sentence. The receipt, or the card, says what it looks at, when, and how many alerts at most.
- Each check uses one of the agent's daily turns. The agent proposes hourly in working hours unless asked otherwise.
- What is told is as good as the model's judgement and the person's instructions. "Not interested in these" rewrites
  them.
- An item told under one id is told again if its source changes the id, or if the agent words its status another way.
- While a service stays lost, every check looks up to seven days back and reads again what it already told.
- A held item keeps its text in `automation_watch_items`, readable by its owner only, until it is told. Audit and
  notices carry ids and counts: "2 new alerts." and a link to the chat.
- It speaks inside OCW, with the notices people already have. It does not send mail or messages elsewhere.
- No new notice or card kind.
