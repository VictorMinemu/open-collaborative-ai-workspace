# 261231-rst: Close it and open it again, every session is where it was

**Problem.** After the app was closed and opened, seven sessions of one repository failed for good with "folder busy",
although nothing worked in their folders. Neither Try again nor another restart helped.

**Wanted.** Close the app or the computer, open it: every session is where it was, what ran goes on, what a person writes
is answered. Nothing stays on Starting or Failed and nobody presses anything.

**Must hold**

- One writer per working tree. A folder is released only when nothing of its agent is left alive, and that is proven.
- No turn runs twice, no permission goes up, no message is lost.
- Installed runtimes (0.8.4 and older) work with the new server, and the new runtime with an older server.
- Sessions that are stuck today return by themselves after the update.

**Tasks**

1. The map of a session's life and the list of bugs: [MAP](261231-rst-MAP.md), [BUGS](261231-rst-BUGS.md).
2. The folder lease: a dead holder is told from a live one and its record is cleared (ADR-0210).
3. The server: a start never fails for good because a folder is busy; every state that can wait has an owner.
4. The link: the first hello does not wait for the CLIs' model lists; a renewal does not cut anything.
5. The daemon and the service units: a stop always gives everything back, within its budget.
6. The screen: the reason of every wait, no row twice, Try again that answers.
7. One permanent test that closes and opens the runtime with several sessions.
8. The map again with the new code, and an independent review.
