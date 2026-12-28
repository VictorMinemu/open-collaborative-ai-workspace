# ADR-0143 · Personal WhatsApp for the personal agent

**Status** Accepted. Stands beside [ADR-0070](0070-messaging-channels.md), which is not changed.

**Date** 2026-12-28

## Context

[ADR-0070](0070-messaging-channels.md) gave an organization a private inbox for outside contacts: an operator links a
company number, people with `messaging.read` and `messaging.reply` answer, a public profile may reply on its own. It
keeps no history from before the link, never reads groups or the account's own messages, and has nothing to do with a
member's personal agent.

Members want their own number available to their personal agent. The example that started this phase: a colleague asks
for a feature on WhatsApp, and the agent opens a new chat with the member that already holds research on how the
feature should work. That needs the member's own chats, including groups and what the member wrote, read only where
the member allows it, for that member's agent only, and never a message sent without the member pressing a button.

The 07.34 infrastructure already does the hard parts in a narrower form: the pinned, reviewed Baileys worker
(`apps/messaging-whatsapp`), one unprivileged disposable container per account through sandboxd, the egress proxy with
its two WhatsApp hosts, the broker secret, credentials sealed per tenant, link and generation, leases and fencing. The
research in `.planning/phases/34-personal-whatsapp-for-alter/34-RESEARCH.md` also found three limits that would break a
company of 100 to 1,000 people: the broker's per-worker network outside [ADR-0136](0136-sandboxes-for-a-whole-company.md)'s
fallback, one always-on worker per member, and one key receipt and one audit row per key batch with nothing pruned.

## Decision

1. **A new capability, a personal mode of the 07.34 worker.** Personal WhatsApp is the member's own number linked as a
   WhatsApp Web device, for that member's personal agent only. It reuses the worker, sandboxd, the egress proxy, the
   sealed key store, leases and the controller, with a `personal` mode added to the worker and the link row
   (`messaging_links.mode = 'personal'` with `owner_user_id`). It is not a second transport and not a change to
   ADR-0070: the organization's inbox, its permissions, its routing and its public replies stay exactly as they are.
   No new egress host: personal mode uses only `web.whatsapp.com` and `mmg.whatsapp.net` on 443.
2. **Off by default, opt-in per member.** An administrator with `messaging.manage` turns on "Personal WhatsApp for
   agents" for the organization; the switch is off on every organization until then. A member may link only while the
   switch is on and the resolver allows the new member grain `messaging.personal` (bots surface, in the standard role,
   denied by a unit's or person's bots module rule like every bots grain). Each member opts in themselves, after the
   risk sentence of point 11. One personal link per member. One number is claimed by one active identity across the
   whole installation (the existing `messaging_active_identity` index): a number already linked as an organization
   inbox or by another member is refused with a message that never says where.
3. **Linking by QR or by pairing code; the number is never kept.** The member links by scanning a QR on a computer or,
   on a phone, by typing their number to get a pairing code. The phone number is used only for that one pairing request
   and is never stored, logged, audited, cached, put in a job or put in a URL; it is not returned in any response. The
   QR is never stored or logged: it lives in API memory for the member's own session only, as in ADR-0070. The linked
   number is shown only masked (`•••• 123`).
4. **The member chooses the scope.** Modes: **all chats**, **only chosen chats** (the default) and **none** (linked, but
   nothing read). The chat list the worker sends is names only, never message text, so the member (or the agent's
   proposal of "work chats") can choose; nothing is allowed until the member saves. History on link is fetched only for
   allowed chats and at most N days back (default 14, maximum 30); everything else in WhatsApp's history sync is dropped
   inside the worker before it reaches the API. Groups are chats like any other. Stored text is kept for the member's
   retention of 1 to 30 days (default 14), unreadable once expired and purged by a job. Removing a chat from the
   allowed list stops reading it and deletes its stored messages in the same transaction. Messages deleted for everyone
   are deleted here; edits replace the stored text.
5. **Owner-only storage.** Scope, chats, messages, cursors and drafts live in new tables that carry the owner and the
   two-policy shape of `agent_onboarding`: a PERMISSIVE policy on tenant and owner and a RESTRICTIVE owner policy, so
   neither an administrator of the same organization nor a user-less transaction reads them. Chat addresses are sealed;
   columns hold opaque handles, never a phone number or a WhatsApp address in plain text. Sweeps across organizations go
   only through SECURITY DEFINER functions that return ids. Disconnecting purges the member's personal data and
   credentials; deactivating the member does the same and fences the link. The organization's messaging routes never
   list, count by name or open personal links; the switch shows only the number of linked members.
6. **Workers on demand, bounded for a whole company.** A personal worker runs only while linking, during a sync window
   (opened per follow-up tick, by a read that needs fresh messages, by a scope change or history fetch, or by a send),
   and stops 60 seconds after it drained with nothing pending; the link stays connected. The installation runs at most
   `OCW_MESSAGING_PERSONAL_MAX_LIVE` personal workers at once (default 50); a window beyond the cap waits its turn, and
   nothing is lost because WhatsApp holds messages for an offline linked device. Turning the switch off, a denied grain
   or a deactivated owner ends any running window and starts no new one. The broker creates every messaging worker's
   network through [ADR-0136](0136-sandboxes-for-a-whole-company.md)'s `createBotNetwork`, so the Docker address pools
   are never the limit. For a personal link, a key batch keeps the receipts it needs, older receipts are pruned in the
   same transaction (`app.prune_messaging_key_receipts`) and no per-batch audit row is written; link, unlink, refusal,
   key refusal and one row per window are audited. Organization links keep ADR-0070's receipt and audit per batch.
   On-demand history requests are paced.
7. **Two agent tools, for the owner only.** `ocw_whatsapp_read` (allowed chats, recent messages, search, new messages)
   and `ocw_whatsapp_draft` (a reply draft, a proposal of chats to allow) are offered only to the member's own personal
   agent, in turns that member writes in their private conversation with it and in automation runs that member created;
   never to a team bot, in a shared conversation, on a consult hop or to anyone else's turn. Every read is outside
   content: it taints the turn, so the turn writes no memory ([ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md),
   [ADR-0126](0126-proactive-agent-memory.md)), and the output reaches the model wrapped as untrusted. A draft is allowed
   after a read, like `ocw_profile_propose`, because the member reads every word before anything happens. The tools are
   decided in the API (`agent-channel/`), return opaque chat and message references, never addresses or numbers, and
   are audited with ids and counts only: never message text, chat names, search queries or numbers.
8. **Sending is off by default and always approved.** A member may turn on "Allow sending after my approval"; until then
   a draft is only text in the chat. With it on, a draft becomes a send only through the new `whatsapp.send` approval:
   one use, bound to the hash of the draft, its chat, its owner and its taint, decided only by the owner on a private
   card ([ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md), [ADR-0060](0060-approvals-notices-and-questions.md)),
   never bulk or automatic. A send whose outcome is unknown is never resent, as in ADR-0070.
9. **Follow-ups are automations the member confirms.** The agent proposes a follow-up only as an `automation.create`
   proposal ([ADR-0060](0060-approvals-notices-and-questions.md)) with source `personal_whatsapp`: the rule is the
   member's own words, the schedule every 5 to 15 minutes within the 288 runs a day ceiling
   ([ADR-0028](0028-automations-and-job-scheduler.md)). Before a run, a database pre-check asks whether any allowed chat
   has a message from someone else after that automation's cursor; when nothing is new the run is recorded skipped and
   no model is called. A cursor per chat makes each message considered once. Per matching message the run opens one new
   agent chat with the member through the fan-out path ([ADR-0039](0039-automation-fan-out-and-team-mentions.md)),
   deduplicated by a hashed key, where the agent may work as a long task
   ([ADR-0042](0042-long-running-bot-tasks.md)). No new realtime trigger.
10. **Onboarding step 8 only when the switch is on.** The interview of [ADR-0142](0142-proactive-onboarding.md) gains a
    WhatsApp step after the voices step only when the organization switch is on and the member may use it: it explains
    the scope options and the risk, posts the link card (the QR or code only in the member's own session), learns the
    member's WhatsApp voice from their own sent messages in allowed chats and may propose follow-ups. With the switch off
    the interview says nothing about WhatsApp.
11. **The fixed risk copy.** The switch, the link card and the settings show the same sentences, in English and
    Spanish: "This uses an unofficial WhatsApp Web connection. WhatsApp may restrict your number; reading only is lower
    risk than sending." and "Messages from other people in the chats you allow are processed to help you. Nothing is
    kept longer than the retention you choose, and raw messages never reach memory."

## Consequences

- The risk of an unofficial connection is the member's and the organization's choice: the administrator accepts it by
  turning the switch on, the member by linking, and both read it in the fixed copy.
- Synthetic tests cannot prove live pairing, history download or delivery, as in 07.34. The live pairing on a real
  phone is a recorded human check at the end of the phase, which also records the media host WhatsApp returns; if it is
  not `mmg.whatsapp.net`, history is reported unavailable and only live messages arrive until an ADR-0070 review.
- A WhatsApp Web protocol change needs a worker release through the 07.34 review.
- Pairing frames and live sessions stay in one API process, as in ADR-0070: no second API replica in this phase.
- Other people's messages in allowed chats are processed for the member; they stay owner-only, bounded by the member's
  retention, and never reach memory.
- A schema migration adds the personal mode, the owner-only tables, the follow-up source and the sweep functions; the
  organization's messaging rows and routes are unchanged apart from never listing personal links.
