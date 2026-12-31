# What goes wrong when the app or the computer is closed and opened

**C** = confirmed by a test or a reproduction. **S** = seen in the code, not reproduced. Severity: 1 = work stops for good,
2 = work stops or is lost until somebody acts, 3 = wrong or late, but it goes on.

## Fixed

| Id | What a person saw | Cause | Sev. | Fix | Proof |
| --- | --- | --- | --- | --- | --- |
| B1 C | Sessions of a repository failed with "folder busy" for good, also after Try again and after another restart | A signal to every process of the app ended the lease helpers without giving the folder back, and a record without a holder counted as busy for ever | 1 | Helpers of their own group that do not heed that signal; the daemon clears a record once nothing of it lives | `checkout-leftovers.test.ts`, on macOS and Linux |
| B2 C | The same after a power cut on a Linux server | Its disk keeps the records of the start before | 1 | A record of an earlier start is dead | the same |
| B3 C | Any folder of the computer refused | A helper killed between creating its record and writing it left an empty one, which made every check fail | 1 | An unfinished record without a holder is removed | the same |
| B4 C | A repository stayed busy while a server that the old agent had started ran | ADR-0209 wrote no note for a repository | 1 | Notes for repositories; the next daemon ends all of that agent | `orphans.test.ts` with the real CLIs |
| B5 C | Within one daemon, a folder whose helper was killed stayed taken until the next restart | An unproven release was never looked at again | 2 | Whoever wants the folder looks again | `checkout-leftovers.test.ts` |
| B6 C | The computer connected and dropped in a loop when an agent was slow to list its models | Hello waited for the lists, and the server gives it ten seconds | 1 | Hello says what is known; the lists follow | `daemon.test.ts` |
| B7 C | About every nine minutes, a question or permission asked at that moment was refused by itself | A renewal closed the link first and then asked for a credential, and the daemon took it for a lost server | 2 | The next credential first; the question waits for the new link | `device-link.test.ts`, `daemon.test.ts` |
| B8 C | A message written just before the close failed: "send it again if it is still needed" | ADR-0200 left it to the person | 2 | It goes again and the agent is told to look first | `restart.int.test.ts` |
| B9 C | A session stayed on Starting | The answer to its start was lost and nobody asked again | 1 | The start is sent again with its id after five minutes | `restart.int.test.ts` |
| B10 C | A quiet session failed for good because another one had its folder | Only a session with a cut turn was tried again | 1 | Every returning session waits, asks within seconds, and again when a folder is freed | `restart.int.test.ts`, `checkout-conflict.int.test.ts` |
| B11 C | A session stayed Offline on a connected computer | Its conversation could not be proven, and it was parked until a connection that had already come | 1 | A new conversation with the history | `recovery.int.test.ts` |
| B12 C | A message stayed in the queue of an idle session | What held it was over, and nobody looked again | 2 | The minute's scan offers every queue of an idle session | `restart.int.test.ts` |
| B13 C | A child that only came back counted as at work; one that ended with a message waiting never told its parent | The states of a return were read as work | 3 | Told apart | `child-sessions.int.test.ts` |
| B14 C | A message that was on its way when the link dropped failed as "folder unavailable" or lost its files | A delivery ended by its link was remembered as an answer | 2 | It has no outcome and runs again on the next link; files are copied once | `daemon.test.ts` |
| B15 C | Agents went on alone after the close | One part of the shutdown that hung held up the end of the agents until the daemon was killed | 1 | Each part has a time limit | `daemon.test.ts` |
| B16 S | Shutting down the Mac was cancelled by the app | It put its own end off to ask the runtime, and macOS cancels the shutdown then | 2 | During a system shutdown it ends at once, also when the person had just chosen Quit | types and the desktop suite only |
| B17 S | On a server, one command that took all the memory ended every session | systemd's default ends the whole service | 1 | `OOMPolicy=continue` in newly written units | `systemd.test.ts` for the text |
| B18 S | Closing the terminal of a runtime started by hand left its agents | SIGHUP was not a stop | 2 | It is one | none of its own |
| B19 C | After opening, the whole list was reordered, Settled sessions came out of it and read "Starting" | Losing and getting a process counted as activity | 3 | Time and place are kept; "Reconnecting" or "Waiting" | `restart.int.test.ts`, `model.test.ts` |
| B20 C | Continue, Try again and Stop waiting did nothing visible when refused | The error was dropped | 3 | It is said | `session-waiting.tsx`, types only |
| B21 C | A session whose agent was being updated failed or waited half an hour | Not ready was no reason to wait, and its end told nobody | 2 | It waits, and asks when the computer reports its agents | `restart.int.test.ts` |
| B22 C | A turn that the runtime no longer knew left the session Offline on a connected computer | It waited for an inventory that would not come | 1 | The session comes back as after a restart | `recovery.int.test.ts` |
| B23 C | A repository would wait for a server that the person's own Claude Code had left there | Any Claude Code environment counted as the old agent's | 2 | The record says that its agent carries a mark | `checkout-leftovers.test.ts` |
| B24 C | A session whose agent was removed or not ready ignored a change to the other agent | The old agent was asked about first, and it never answered | 2 | The change goes first, at once | `runtime-switch.int.test.ts` |
| B25 C | A conversation was replaced by a summary because the computer went off at that moment, or by Try again while it was off | Off was read as "cannot be proven" | 2 | Nothing is decided about a computer that is off | `restart.int.test.ts` |
| B26 C | A session with Full access stayed away after its owner had withdrawn that while the runtime was closed | Its agent was asked for the mode of before, which that computer no longer offers | 2 | It is asked for any lower one, and its start is lowered on the way as always; Try again still gives Full access back once the owner allows it | `restart.int.test.ts`, `start-after-reconnect.int.test.ts` |
| B27 C | An application that the agent had opened on a Mac (a browser, an editor) could be ended by Stop or at the next start | `open` hands over the agent's whole environment, its marks included | 2 | What the system started as an application is the person's | `turn-processes.test.ts`, `checkout-leftovers.test.ts` |

Sessions that B1 or B10 had ended in the last seven days return by themselves, except those whose waiting message is
older than two days (Try again brings them back): migration
`20270216090000_busy_sessions_return`, tested in `upgrade.int.test.ts` and `restart.int.test.ts`.

The permanent test is `close-and-open.int.test.ts`: the real API, daemon and Claude Code with several sessions, closed,
killed twice in a row, and killed with a network drop.

An independent review of the server and the screen found B24 to B26 and five faults of this change itself (tries counted
together, a message with chosen files sent without them, a wrong sentence for an unread message, a new session that lost
the choice about a busy folder, old messages run by the migration). All are fixed, each with a test that failed before.

A second one of the runtime and the app found B27 and six faults of this change: on Linux a program that hides itself
(`ssh-agent`, the session manager's helper) kept every dead lease until the next restart; `CODEX_HOME` set by the person,
or their Codex in a terminal, did the same; a question asked while the link was closing was still refused; a clock that
jumped could release a folder with its agent alive; a Claude Code left by a runtime before 0.8.4 was not recognised; and
B16 missed a quit already begun. All are fixed. All but the last have a test that failed before, and the Linux ones also
ran in a container with a real `ssh-agent`.

The full run found two more of this change: B26 had lowered such a session for good, so Try again no longer gave Full
access back; and on a busy computer a program that ended while it was looked at made a dead lease wait. Both are fixed.

## Not fixed, and why

| What | Why it stays |
| --- | --- |
| C: workspace and connector tools of a turn at work are lost when the link renews (about every nine minutes) or drops, until the next message | They are granted to one link on purpose. The remedy is to renew the credential on the open link, which changes the sign-in of devices and needs its own decision |
| C: approvals of the session's browser and of a folder session are refused when the link renews | They hold a live page or a snapshot whose state must be proven again |
| C: a message sent in the first second after a computer is paired for the first time may lack those tools | The first list of models now arrives just after hello. Every later connection has the stored one |
| S: if the computer goes off between the two renames of an update on macOS, the app is missing until the installer is used | A window of milliseconds. A remedy needs a helper that runs at login |
| S: the old app opened by hand during its own update may run beside the new one | The helper waits for the old process, not for a new one |
| S: a runtime whose shutdown fails for one session leaves the leases of the others of that agent | The next daemon clears them (B1) |
| C: a resumed start is confirmed only after the agent answered, up to 20 seconds | It is a real check that the conversation was saved |
| A quiet session of a computer that is off for more than a day is listed as Offline | The rule of phase 07.10 |

## Not tested

- A real restart of a computer, a real power cut and a real sleep. They are simulated by killing everything at once and by
  records of an earlier start.
- The installed app: quit during a real macOS shutdown (B16) and an update over a running one.
- Windows. It hosts no sessions today.
