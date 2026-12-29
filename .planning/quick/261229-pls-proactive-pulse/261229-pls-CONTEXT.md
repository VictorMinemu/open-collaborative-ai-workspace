# Proactive pulse: context and decisions

Point 12 of the 2026-12-28 review. A person asks their agent "warn me about important mail" or "send me a summary
every morning" (or "are projects and orders on time?") and wants to hear only what matters.

## Diagnosis (what exists and why it does not serve)

1. The private-chat guidance (`apps/openclaw-channel/src/work-guidance.ts`) sends every recurring request to a written
   "Propuesta: Vigila ..." text. It never reaches `ocw_automation_propose`, so nothing becomes active.
2. An automation run needs a visible answer: a silent run is a failure (`no_reply`, breaker after three). Every run also
   opens a new chat with its own card. An hourly check is therefore noise or a fault, never silence.
3. Runs know nothing of earlier runs: no "already told", no reason, quiet hours, daily cap or grouping.
4. "Pulse" (`modules/background/pulse*`) only looks again at open follow-ups. It never reads a connected account.
5. One lost account fails the whole run, so the other accounts go silent too.

## Decisions

- D-01 A watch is an ordinary automation (`agent_turn`, personal agent, `dm`, cron) with `watch` settings:
  `{ quiet: { from, to } | null, alertsPerDay: 0..20 (5), summaryAt: "HH:MM" | null }`. No second scheduler. Pulse stays
  as it is.
- D-02 Next instant = the earlier of the next cron instant outside quiet hours and the next `summaryAt` on the cron's own
  days. `alertsPerDay: 0` runs only the summary.
- D-03 One chat per watch with one standing card (`run_log_message_id`, as fan-out does). A check with nothing to say
  posts nothing and its run ends `answered` / `nothing_new`.
- D-04 The run answers only through `ocw_watch_report` (items with a stable key, a title, a reason and `urgent`; an
  optional summary; services it cannot read). The API decides: dedupe by keyed hash, cap, quiet hours, hold for the
  summary, one message and one `agent.notice`. A run that ends without a report is a failure, never "nothing new".
- D-05 Watch turns are read-only by the API's own tool offer: no connector tool that writes, no web, sandbox, sends,
  notices, questions or new chats. Ordinary posts from a watch turn are refused.
- D-06 A service that is missing or lost is told once per episode, and never silences the others.
- D-07 The text of a told item is only in the chat message. A held item keeps its text in an owner-only table until it is
  told. Audit has ids and counts only.
- D-08 Approvals stay: `automation.create` and `automation.change` cards. They are the hook for ADR-0150.
- D-09 The bot's own model and daily limit apply; no new model or paid service. The card states how many checks a day.

## Not in scope

Reaching the person outside OCW, acting on mail, and the onboarding proposals (ADR-0144 to 0146, another branch).
