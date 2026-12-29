# 0160. Skills and Work Zone from the chat

## Status

Proposed. Supersedes, for a personal agent's private chat with its owner:

- in ADR-0063, that a skill update replaces the whole folder, and that saved drafts count towards the ten a day
- in ADR-0129, that the agent never answers an approval inside a session

## Date

2026-12-29

## Context

A person tells their assistant "don't write posts like this, write them like these". The assistant could not change the skill. It never sees a skill's id, an update replaced every file, and a skill of a team or of the catalog was a dead end. Nothing undid a saved change.

In Work Zone the assistant could start a session and then lose sight of it. The chat heard nothing when it finished, failed or asked for permission, and the permission could only be given in Work Zone. Only sessions of a bot with its own Work Zone profile reported back.

ADR-0150 already settles when a person's words are permission. This decision uses it for both.

## Decision

### Skills

**Say it and it changes.** `ocw_skill_draft` takes a skill's name, as the turn lists it, with `changes` (replace an exact text, or add one) or `undo`. The API finds the skill among the ones the person has in effect. Files and frontmatter that the change does not name stay as they are. With the person's words (ADR-0150) the new version is saved at once and the chat shows a receipt with what changed and Undo. Without them it is a card.

**Someone else's skill is never changed.** For a skill of a team, the company, a colleague or the catalog the person gets their own copy with the change, which applies to them at once. A skill the company requires would still win over the copy, so the call is refused with who can change it. Publishing for others keeps its review. The copy keeps the outside-content mark of its source.

**Outside content never changes a skill.** In the turn that read it, every change is a card. In later turns, what the change adds must be the person's own words or a draft they were shown, as in ADR-0150. What it takes out, a dropped or replaced file included, must be in the message this turn received or in what the agent wrote just before it. The secret and program scan runs on every version as before.

**Undo.** It works while the saved version is still the one in use. An update goes back to the version it started from. A new skill or a copy is deleted, unless somebody else already has it. In the chat, going back needs the person's current message and no quoted text: it only reaches the version they had before, one step, and leaves its own receipt.

**Limits.** Drafts that were saved do not count towards the ten a day. One draft per turn stays.

### Work Zone

**The assistant follows what it was asked to do.** A session it started or prompted for its owner gets a `bot_work_sessions` row and a live card in that chat. `started_by_agent_id` stays null, so the session is the person's and the assistant gains no control over it. A later request from another chat moves the reports there, and the old card says so.

**What comes back.** The assistant gets a turn when the last thing it sent ends or fails, and when a permission request, a failed session or an offline computer stops it. Whatever the person does themselves in Work Zone wakes nobody. That turn may read that one session and nothing else of the Work Zone. It tells the result in the chat.

**Answering a permission request.** `answer_approval` allows one request once, or denies it. It never allows for the rest of the session. The person's yes counts only when the assistant showed that exact request, character by character in a code block, just before the message this turn received, and the text says all of it: nothing shortened, no file it does not name, no browser site, no plan. Anything else shows a card with the request, its tool, files and site. A request with something masked or invisible in it, about a path outside the project, or with more files than the card can list, is allowed only in the session. A no needs no such proof. What a colleague's message or the answer to it showed proves nothing (ADR-0151). The right to approve that tool, the browser rule (only the person it runs for) and the consent of the device's owner (ADR-0085, 0154) are checked when it is asked and again when it is applied.

**Not in a colleague's request.** A turn that works on a colleague's request (ADR-0151) has none of these tools.

**The chat stays free.** The turn ends when the session starts. The live card shows the state, and a question about it reads the session.

## Consequences

An undo in a chat that read outside content earlier relies on the agent having understood the person. The harm is one step back to a version they had, with a receipt.

A person whose team skill improves later does not get the improvement in their own copy. Undo on the receipt, or deleting the copy, returns to the shared one.

A request the assistant paraphrases, or that the runtime itself shortened (a command over 300 characters), costs one card. The API recognises a shortened text by the marks today's runtimes leave. A flag on the device's event would be firmer and can come with the next change of that protocol.

Runtimes here have no tool to ask a question. A question is the text a turn ends with, and the assistant reports it like a result.

There is no migration. The API comes before the plugin. An older plugin sends no `changes` and its wake text says that it cannot approve, so the person answers in Work Zone as before.
