# ADR-0170 · Attaching a file is input to a prompt, not sharing a session's file

**Status** Accepted. Supersedes one use of `work_session.files_share` and one of `work_session.files_view` in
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

## Decision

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

## Consequences

- No migration and no new grant: sessions, templates and rules stay as they are. Rules written only to make attaching
  work can stay; they also give `files_share`.
- `attach-rights.int.test.ts` runs without any `files_*` rule. A test about attaching must not create one.
- An archived, revoked or left session refuses as before, and so does a denied right between the upload and the turn.
