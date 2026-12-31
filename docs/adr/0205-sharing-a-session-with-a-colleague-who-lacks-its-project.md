# ADR-0205: Sharing a session with a colleague who lacks its project

- Status: Accepted
- Date: 2026-12-30
- Amends: [ADR-0127](0127-sharing-one-folder-of-a-computer.md) (where a folder can be shared from),
  [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md) (what the People search answers)

## Context

The People field of a session offered only people who could already use its project. On a personal project that is
usually nobody, so typing a colleague's name answered "No one … matches". A separate Share action for the project did
not help: people type the name.

A session cannot be opened without its project. `app.work_session_access` counts a session's audience only for people
who can use the device or the folder. Opening one session alone would need a new access level, with its own answers for
files, changes, prompts and the live stream.

## Decision

1. **The search also returns matching colleagues without the project**, apart from the people who have it, and how they
   get it: `folder` (the caller owns the computer), `device_owner` (someone else does) or `team` (its leads and admins).
   They are the members every people picker shows, under row security. `canOpen` is false for someone the resolver
   would refuse anyway, such as a person without the Work Zone.
2. **On the caller's own computer, choosing one asks first** and says what comes with it. Yes sends one request, the new
   audience plus `shareProjectWith`. In one transaction the API shares the folder at Ask first (the grant of ADR-0127,
   with its rules, its limits and its audit event), changes the audience, and checks that the person can now open the
   session. If any step is refused, nothing is kept.
3. **Never silently.** Without `shareProjectWith`, a person outside the project is refused as before. People who already
   have access keep the mode they have.
4. **Elsewhere the panel says why and who can do it.** A team project keeps its own membership.
5. **New session** has no session to change yet, so its yes shares the project at once, through ADR-0127's own route,
   and says so.

## Consequences

- The person gets the folder, not only the session: its files through the agent, its sessions open to everyone who uses
  it, earlier ones too, and nothing else on the computer. A start of their own still needs the owner's consent (ADR-0085).
- Taking them out of the session does not take the folder back. Share on the project does.
- A narrower grant for one session is not built.
