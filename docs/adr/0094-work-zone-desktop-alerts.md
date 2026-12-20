# ADR-0094 · Work Zone desktop alerts

## Status

Proposed

## Date

2026-12-16

## Context

A member can have the main workspace, a chat, a saved file and Quick Chat open
at once. A session event can also reach the same person through an approval
and a follow notice. A reconnect can replay either delivery. The member or the
decision may change while the application is waiting for a response.

## Decision

Only the primary installed workspace presents these five Work Zone alerts. It
must have the primary route subscription, the installed origin and location,
and a viewer matching the signed-in user, organization and current login.
An initial-route bridge belongs to a secondary window. The desktop flag alone
does not authorize a display. Ordinary chat and web notifications keep their
own delivery rules.

The server decides the recipient, current permission and popup preference.
The user stream supplies a candidate. The renderer reads the current notice
through the authenticated desktop transport. It checks the account, window,
preferences, system permission, age and foreground route before presentation.
A change of viewer, loss of access or a muted interval retires affected reads.
Closing the shell also closes outstanding notifications. A late reply cannot
revive the retired work.

| Source | Title | Body |
| --- | --- | --- |
| Task completion | Task completed | A task finished in Work Zone. |
| Task failure | Task failed | A task could not finish in Work Zone. |
| Pending approval | Approval required | A Work Zone session needs a decision. |
| Direct mention | You were mentioned | Someone mentioned you in Work Zone. |
| Device disconnect episode | Device offline | A Work Zone device disconnected. |

Keep the copy fixed. Device names, paths, request arguments, session titles and
message excerpts stay inside the workspace. A prompt completion alone does
not indicate task completion.

Deduplicate at presentation by workspace origin, organization, recipient,
event kind and canonical source ID. One device disconnect has a single episode
ID across its affected sessions. A later disconnect has its own ID. The
renderer admits at most 64 pending lookups. Its in-memory record of completed
presentations holds at most 2,048 entries and expires each after ten minutes.
If full, suppress an additional alert. A failed presentation releases the
reservation. This state survives shell remounts in the same window. It is
discarded when that renderer is destroyed.

Activation reads the notice, the authorized session and then the same notice
again. It checks the current owner after each wait. An approval must still be
pending and an intended approver must still be able to decide. A follow alert
requires current participation as a follower. A current click focuses the
workspace and opens its internal route once. A click never decides a request
or starts a runtime.

## Consequences

A slow or offline client may miss a popup. Members can use their authorized
inbox. The application keeps no disk history of displayed alerts. A full
restart can present an eligible event again within the freshness window.

The local Electron smoke uses a synthetic workspace, real API and four real
windows. It replaces the operating system notification object and records
only counts. It checks the application boundary, including one activation
and one disconnect episode for two live sessions. The web tests cover delayed
reads, closure, replay and changes of eligibility.

On a packaged macOS, Windows and Linux build, verify all five events using
the system notification center. Check lock-screen privacy, Do Not Disturb,
focus after activation, dismissal after withdrawal, and duplicate suppression
with secondary windows open. Record each platform separately. The renderer
probe cannot establish system presentation or lock-screen behavior.
