# ADR-0206: A session reopens on the branch its agent chose

- **Status:** Accepted
- **Date:** 2026-12-30

Extends [ADR-0080](0080-physical-checkout-ownership.md) (a checkout is owned by its physical identity). It is not edited.

## Context

A session with its own copy starts on the branch `ocw/<session id>`. Agents often move that copy to a branch with a
better name, or rename it, and then open a pull request from it. The session kept working until the runtime restarted.
Then it was refused for good with `checkout_unavailable`, and its Changes tab was refused at once, because the copy had
to be on the original branch. A copy with a detached HEAD, at any commit, was already accepted.

## Decision

1. **A copy with a verified binding reopens on whatever branch it is on.** The proof is the recorded folder, its Git
   administrative directory and its repository, all by physical identity, and its one entry in `git worktree list`.
2. **Without a binding nothing changes.** A new copy, and one whose allocation was interrupted, must be on the session's
   own branch at the admitted commit. A copy that belongs to nobody is never adopted.
3. **Tandem does not move the copy back.** The branch and its commits stay as the agent left them.
4. A branch that changes between the check and the launch is still refused, as a moved commit is.

## Consequences

- No new right: the agent could already run on any commit of that copy, and Git keeps a branch in one copy at a time.
- The runtime decides this, so a computer needs the new desktop app or runtime.
