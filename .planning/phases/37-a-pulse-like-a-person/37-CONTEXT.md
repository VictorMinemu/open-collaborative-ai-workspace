# Phase 37: A Pulse like a person — Context

**Direction approved:** 2026-12-30, with no silent trial week: it works from the first day. The decision and its limits
are in [ADR-0198](../../../docs/adr/0198-a-pulse-like-a-person.md) (proposed until this plan is reviewed).

## Goal

A personal agent notices what matters to its owner, writes first in one chat, with the work already advanced, and stays
silent the rest of the time. The owner can answer there and it acts.

## Decisions

- **D-01** The agent judges what matters, when and in which words. Code holds permission, hours, caps, cost, duplicates
  and proof. No word lists, no notice types with a fixed rule, no case per service.
- **D-02** On for everybody in a company that switched it on, and it introduces itself. The company switch is off on
  every installation until its administrator turns it on. Each person can stop it with one sentence or one tap.
- **D-03** From the first day it reads what its owner can already see in Tandem and the owner's own private chats with
  that agent. Connected accounts only after a yes that names them.
- **D-04** At most 5 messages and 8 wakes a day by default. Nothing outside working hours, days off included, unless the
  person asked for it.
- **D-05** A wake only reads. It cannot send, open links or change anything. An action needs the person's answer.
- **D-06** It uses the model of the agent, with its own allowance of turns, and stops before the person's work does.
- **D-07** One Pulse per person, on one agent, with one chat.
- **D-08** No silent week. Quality is measured with a set of cases on the real model before the pull request.
- **D-09** An answer inside an existing mail thread asks for one tap on a card. Changing the permission rule for it is a
  separate decision.
- **D-10** Installed clients parse closed lists: no new value reaches a list they already read. New data uses new routes.

## How a day works

1. **Look** (code, every few minutes, no model). Is there anything new since the last wake, or is a chosen time due?
   The only two answers are "nothing new" and "something new". It never says "not important".
2. **First read** (small model, closed answer). Now, or at the next wake? It drops nothing.
3. **Wake** (the agent, reading only). It gets the facts, its open matters, its last messages and what became of them.
4. **Speak** is an explicit act: one `ocw_pulse_report`, with a message or without.
5. **Second look** (small model, closed answer): would a sensible colleague interrupt with this now?
6. **Proof** (code): hours, cap, duplicates, sources read in this turn, items still open. Then it is posted.

## Delivery

One pull request to `staging` with plans 37-01 to 37-06. Each plan is a commit that passes its own tests.

| Plan | Result |
| --- | --- |
| 37-01 | Contracts, migration, switches and clock. Nothing speaks yet |
| 37-02 | The agent wakes, thinks and writes in one chat |
| 37-03 | Answers in that chat work, and matters stay on its mind |
| 37-04 | Mail, calendar and other accounts after a yes |
| 37-05 | Screen, pop-ups and introduction |
| 37-06 | The set of cases on the real model, and the numbers |

Later pull requests: end of a meeting as a moment to write, week close, learning beyond its last messages, Slack and
Outlook checks, company services, push from the service instead of asking.

## Not in this phase

- No web push or mobile push. A pop-up needs the app or the web open, as today.
- No reading of a colleague's chats, Work Zone transcripts, HR data, incognito or shared AI chats.
- No writing outside Tandem without the owner's answer.

## Files other threads are changing

`approval/chat-consent.ts` (sign-in card and WhatsApp). This phase does not change it.

## Review of the plan

An independent review against the code on 2026-12-30 changed the first draft: own rows instead of an automation, the model
asked outside every lock, arguments kept only for Pulse checks, no connector tool before the yes, less and more of Pulse
as two operations, and the marks of outside text carried from wake to wake.
