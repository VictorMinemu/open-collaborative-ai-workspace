# ADR-0170 · Files, queue and steer come with the right to prompt

**Status** Accepted. Supersedes one use of `work_session.files_share`, one of `work_session.files_view`, and the rule
that only an exact allow grants `work_session.queue` and `work_session.steer`, in
[ADR-0079](0079-work-zone-permission-templates.md) and [ADR-0086](0086-work-session-participant-grains.md). Their
tables, templates and every other rule stay.

**Date** 2026-12-29

## Context

[ADR-0045](0045-work-zone-prompt-files.md) lets the person sending a Work Zone prompt attach any file to it. Until v0.7.0
that took `work_session.prompt` and `attachment.upload`. The participant grains then made the upload, the queued prompt,
its dispatch and the copy to the device also ask for `work_session.files_share`, which needs `files_view`. By ADR-0079
no role, creator or template grants those two: an administrator must write a rule that names the person. Nobody could
attach anything without one, the session's creator on their own computer included. The composer still offered the
paperclip and the upload answered "You do not have permission to do this". The tests wrote the rule first, so they
passed.

`files_share` is the right to hand a session's files to other people. Giving the runtime a file for your own prompt is
the same act as typing the prompt.

`queue` and `steer` had the same fault. Nobody held them without a rule that named them, so a person could not write in
their own session while its agent was working, and a session that had to wait for its device refused the message.

## Decision: files

- **Attaching needs what prompting needs, plus the right to upload:** `work_session.read`, `work_session.prompt` and
  `attachment.upload`, on a session that is not archived. One list (`ATTACH_RIGHTS`) is asked at the upload, at its
  completion, when the prompt is queued, when it is dispatched and when the device fetches the file. Only the uploader's
  own ready files of that session's conversation qualify, as before.
- **So a collaborator may attach** (their template has PROMPT). A reviewer and a viewer may not.
- **You see what you attached.** Whoever may prompt sees their own input files on their prompts and their previews without
  `files_view`. The original's download still needs `files_download`, other people's files still need `files_view`, and a
  file the runtime delivered as a result ([ADR-0103](0103-work-zone-results.md)) is not an input, so it is unchanged.
- **`files_share` keeps its meaning:** publishing a session's files to other readers and the bot's file transfers. Nobody
  gains it here. To stop a person attaching, deny `attachment.upload` (anywhere) or `work_session.prompt`; a deny of
  `files_share` alone no longer does.
- **The page says it first.** The session's `viewerCan` carries `attachment.upload` together with the right to prompt.
  Without it there is no paperclip, and a paste or a drop says why in one sentence. Chats say the same when the workspace
  or the person cannot attach.

## Decision: writing while the agent works

- **A person who may prompt may also queue and steer.** The resolver adds both (`promptCarries` in `resolve.ts`) when a
  person's own grants contain `work_session.prompt`. It does so before the ceilings, the denies and the prerequisites,
  so each of them still removes it. No route, job or page has an exception. Submit, dispatch and the steer's delivery ask
  the same question again.
- **Your own waiting message is yours.** You may edit, cancel and reorder it. The resolver learns whose message it is
  from one fact, `queuedPrompt: "own" | "other"`. For `other`, only a rule that names the person counts, as before. A
  message a bot wrote is nobody's own. A message an agent sent to a child session in a person's name (ADR-0158) is that
  person's.
- **Reordering your own never moves anyone else's.** While other people's messages wait, yours only trade places with
  each other and every other message keeps its exact place. Run next and priority would jump the queue, so they then
  need `work_session.reorder_queue` by rule. Alone in the queue, you may do all of it.
- **Ceilings stay.** A reviewer and a viewer still cannot write. A collaborator has QUEUE and STEER in their template, so
  they get both. Cancel and reorder of one's own message ask the ceiling for QUEUE, because they only undo or arrange
  what QUEUE let in. A launch ceiling saved without QUEUE or STEER keeps them out.
- **An explicit deny wins.** Denying `queue` also closes one's own waiting messages. Denying `steer`, `cancel` or
  `reorder_queue` closes only that action.
- **Agents gain nothing.** The addition is for user principals only. An agent still needs its own named rules, and the
  outside-content rules do not change. Work done as a person (their `ocw_session` child tools, their personal agent's
  proposals) follows that person's rights, so a message to a busy child session now waits in its queue.
- **A message that would start a finished session again asks what that start asks.** If the session's creator may no longer
  use its computer or project, the message is refused at once instead of waiting for ever.
- **Stop and send** (replacing the running turn) jumps the queue. It still needs `reorder_queue` by rule.

## Consequences

- No migration and no new grant: sessions, templates and rules stay as they are. Rules written only to make attaching
  work can stay; they also give `files_share`.
- `attach-rights.int.test.ts` runs without any `files_*` rule. A test about attaching must not create one.
- `queue-rights.int.test.ts` deletes every allow rule first. A test that must see a refusal writes a deny.
- An archived, revoked or left session refuses as before, and so does a denied right between the upload and the turn.
