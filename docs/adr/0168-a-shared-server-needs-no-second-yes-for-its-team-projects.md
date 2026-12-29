# ADR-0168 · A shared server needs no second yes for its team projects

**Status** Accepted. Supersedes, for team projects on shared service devices only, the rule of
[ADR-0085](0085-work-session-admission.md) that a repository on a service host also needs the owner's consent.
[ADR-0154](0154-starting-a-proposal-on-someone-elses-device.md) keeps applying wherever a start still asks.

**Date** 2026-12-29

## Context

ADR-0085 asks the owner of a device before anyone else starts a session there. That protects a personal computer. On the
team's server it stopped the team: the owner had shared the server with the company, chosen the highest mode and
assigned the teams, and still every new session of every colleague waited up to 24 hours as a private request in
Settings › Devices. The first person to meet it in production read it as "I have no permission". Nobody in the company
had a standing permission, because nothing says that one is needed.

## Decision

- **Sharing a service device is the owner's yes for its team projects.** It applies when all of these hold: the device
  is a server (`host_kind = 'service'`) with its current signed identity, its owner shared it (with the company or with
  named people or units), and the folder is linked to a team project that is not archived.
- **Every other check is unchanged and comes first:** project access, `device.use`, the role, the sharing's mode limit,
  the workspace policy and the device's own opt-in. Somebody outside the project gets what they got before.
- **It is recorded as ADR-0085's ordinary standing permission.** The first start by somebody else writes one per agent
  (`app.ensure_shared_host_grants`), in the owner's name, audited as `work_host_grant.created` by the system with
  `source: "shared_server"`. Admissions, delivery, agent switching and withdrawal use it like any other. Its mode is the
  highest one because it grants none: the sharing's limit and the policies decide the mode on every turn.
- **The owner keeps the last word.** They see it in Settings › Devices and may revoke it, which stops its sessions as
  today. A permission they revoked, capped at a lower mode or limited to one team is never written over, also after the
  device gets a new key: the next start asks them.
- Personal computers, folders outside a team project and archived projects are not covered.

## Consequences

- Members work on the team's server without waiting for its owner. A request that was already waiting stays with the
  owner; the person can simply start again.
- Whoever may link a folder of a shared server to a team project, or assign a team to it, now decides who can start
  there. Both were already audited and need `work_project.manage`.
- An owner who wants to approve each start on a server stops sharing it, or revokes the project's permission.
- No migration: the function is part of `post-migrate.sql`. An older API ignores the rows it did not write and reads
  them as permissions the owner gave.
