# ADR-0203 · Terminals in the Work Zone

**Status** Proposed

**Date** 2026-12-30

Extends [ADR-0035](0035-work-zone-local-browser.md) (a child process beside the daemon, live view over the Device Link) and
[ADR-0127](0127-sharing-one-folder-of-a-computer.md). It changes neither.

## Context

A person working in a session often needs a shell in the same folder: to run the dev server, look at a log, answer a
`git` question. Today they leave the Work Zone for it, and from a phone they cannot. T3 Code has terminals beside its
threads, and Víctor asked for the same here.

A terminal is not one more panel. Whoever types in it has everything the owner of that computer has. A Work Zone session
is held by modes, approvals and the resolver. A shell is held by nothing once it is open.

## Decision

### Who

**Only the owner of the computer, on that computer.** A new permission, `device.terminal`, comes only from the `owner`
relation of a device. No role has it, no rule can give it (non-delegable), a rule or the unit's module access can take it
away. An admin, a lead, a teammate with the project or the session, a person the computer is shared with, a bot and the
tools of a session all get the answer for something that does not exist.

**Never on a server other people use.** A device that runs as a service, or that does not say how it runs, is refused
while it is shared: with everyone, with a person or a team, or through one of its folders. Sharing it later closes its
terminals. A desktop computer its owner shares keeps them, because the owner is still its only user at the keyboard.

### Two switches, both off

| Switch | Where | Default |
| --- | --- | --- |
| `allowTerminals` in the Work Zone rules | the organization, `work_zone.manage` | off |
| `terminal` in `runtime.json` | the computer itself: `ocw-runtime terminal on`, or the desktop menu | off |

The second one is never settable from the server or the web. The API reads both when a terminal is opened and for each
connection, and again when the rule, the computer, its sharing or the person's access changes, and every 15 s. The daemon holds its own copy: it refuses to open or attach until
this link has told it the organization's rule, and it never asks the server about its own switch. When either goes off,
the device is revoked or the person loses access, the terminals end and their processes with them.

### Where it runs

The daemon starts one child, `ocw-runtime terminal-agent`, over stdio, on the first terminal. No port, no socket. It holds
the PTYs. A crash in native code ends the terminals and never the daemon. When the daemon goes, by a stop or a crash, the
child sees its input close and kills what it started.

- **PTY:** `@lydell/node-pty` 1.1.0, MIT, exact pin: Microsoft's `node-pty` 1.1.0 with one prebuilt package per platform
  (macOS, Windows and Linux; arm64 and x64) and no install script, which our `npm ci` and pnpm both refuse to run. It is
  installed beside the bundle like `playwright-core`: a server's lock names the four macOS and Linux builds (about 500 KB),
  the desktop app carries its own platform's, signed before the inventory in a protected build. Alpine (musl) has no build.
  Where it does not load, the device says it cannot open terminals and everything else works as before.
- **Environment:** an allowlist (home, user, shell, language, `PATH`, the SSH agent, the desktop session, and on Windows the
  system folders). Nothing named `OCW_*`, no key from `service.env`, no proxy credential. The shell starts as a login
  shell, so the person's own profile sets the rest.
- **Folder:** the project's folder, or the session's own folder or worktree. The API sends ids and the daemon resolves
  them, so no path crosses the link in either direction. A session whose own copy is gone gets no terminal: it never falls
  back to the project's folder.
- **Checkout lease:** never read, taken, blocked or released. When a session is working in the same folder the terminal says
  so in one sentence.

### What travels and what stays

Frames are ephemeral, over the authenticated Device Link: `terminal` (API to device), `terminal.report` (device to API) and
one binary kind for output. Between API instances they cross Redis pub/sub and are never kept there. Nobody but the
owner's own sockets receives them. The person's socket is `GET /api/v1/live/work-terminal/:id`, opened like the live view.

**What a terminal shows or is told is never stored, logged, audited, traced or given to a model.** The recent output is a
screen and 2,000 lines in the child's memory. `work_terminals` keeps ids, the name the person typed, the state and the exit
code. Audit has `work_terminal.opened`, `.closed` and `.refused`, with ids and a reason. The title and the folder a program
announces (`OSC 0`, `2`, `7`) are dropped: the protocol has no field for them. The one thing the device adds is whether a
program is running, a yes or no: on macOS and Linux, whether the terminal's foreground process group is another than the
shell's; Windows never says yes.

The owner's raw output can contain absolute paths of their own computer: a prompt or `pwd` prints them. This is the one
exception to principle 7. It is theirs, it reaches only them, and it is kept nowhere.

Selected text goes to a prompt only when the person presses "Add to message". It lands in the message box as their own
text and they still have to send it.

### Reconnecting

The child feeds a headless copy of the same emulator the browser uses (`@xterm/headless`, MIT). A connection gets that
copy's screen, modes and scrollback, then the live output. Raw history is never replayed: it would start in the middle of
a sequence and ask the terminal old questions whose answers get typed into the shell. The copy on the device is also the
only one that answers a program's questions; the browsers' copies stay quiet, so two windows never answer twice.

### Untrusted output

- Text only: the emulator draws cells, never HTML.
- Links open only for `http` and `https`, in a new tab with no opener. A link whose text hides its address asks first and
  shows the address.
- The clipboard is written only by the person's copy. `OSC 52` is ignored, read and write.
- Pasted text goes through bracketed paste with its control characters removed.

### Limits

| Limit | Value |
| --- | --- |
| Open terminals per computer / per person | 8 / 16 |
| Connections per terminal; a fifth closes the oldest | 4 |
| Opened per person per minute | 20 |
| Screen | 400 × 200 |
| Output unread by a connection before the device stops sending to it | 256 KiB |
| Output read from the programs of one terminal | 4 MiB/s |
| One message typed or pasted / per second | 16 KiB / 512 KiB |
| Left with nobody looking, at the prompt | 12 h |
| Left with nobody looking, with a program running | 72 h |

A connection that stops reading never slows the program. It is skipped at its window's limit and gets the current screen
when it reads again, so a phone left in a pocket never stops a build. The program itself is paused only above the rate, or
while more than 1 MiB waits for the device's own copy of the screen.

The live socket says the state every 15 s; a client that hears nothing for 40 s connects again. It closes with 1000 (it
ended, or a newer window took its place), 4403 (no longer allowed) or 4401 (sign in again).

Closing kills the shell, its descendants, every process on its terminal and those seen there before: `SIGHUP`, then
`SIGKILL`; on Windows, `taskkill /T /F`. The shell's own exit takes its background jobs too, `nohup` included. On Linux the
processes are read from `/proc`, so a minimal server without `ps` is cleaned the same. On macOS a job started less than a
second before the shell exits can be missed.

### On screen

Terminals stand in the left sidebar under the sessions of their project, and open in the main area at
`/work-zone/terminal/:id`; a wide screen shows up to three side by side. On a phone, a row has the keys its keyboard lacks.
Tab belongs to the shell, so Shift+F6 leaves the terminal. Search is Cmd+F on a Mac and Ctrl+Shift+F elsewhere, because
Ctrl+F is the shell's.

## Threat model

| Threat | What holds it |
| --- | --- |
| A teammate, an admin or a lead opens, sees or finds one | `device.terminal` from the owner relation only; restrictive owner RLS on `work_terminals`; events only on `user:<owner>`; the same 404 as an unknown id |
| A bot or a session's tool opens one | routes accept a person's sign-in only; no agent-channel, MCP or `ocw_session` operation exists |
| A stolen browser session of the owner | both switches off by default; sign-out and revocation close the sockets; every opening is audited. While both are on, a stolen session is a shell on that computer. This is the main reason for the defaults |
| The server is taken over | it can open a shell only on computers whose owner turned the local switch on. That switch is the last word and cannot be set from the server |
| A rule changes while a terminal is open | access is decided again on every change and every 15 s; the device ends what is no longer allowed; a link that brings no rule within 60 s counts as a no |
| An old link or another device speaks for a terminal | output counts only from the link the terminal's own computer has now, checked with the device relay across instances |
| Output attacks the browser | see "Untrusted output"; bounded frames, windows and scrollback |
| A program floods | the PTY is paused, never buffered without limit |
| The daemon's secrets reach the shell | environment allowlist. The shell runs as the person and can read what the person can read, including the runtime's own folder, exactly like the terminal of their system |
| Processes outlive the terminal | kill by tree and by terminal, end of input in the child, and a check at start. A program that left on purpose (`setsid`, `tmux`, a system service) stays, as in any terminal |
| Two windows type at once | they are the same person; the size follows the window used last |

## Alternatives

- **`node-pty` itself:** its package runs an install script and compiles on Linux. Our installs block both.
- **T3 Code's Ghostty build in WebAssembly:** its own fork of an emulator to maintain, for a gain nobody here has asked for.
- **Storing the scrollback on the server** so that it survives a restart: it would put everything a person types in the
  database.
- **Letting admins use the terminal of company servers:** useful and a different decision, with its own consent and record.

## Consequences

- Nobody has terminals until an organization and a computer say yes.
- Restarting the runtime or updating it ends the open terminals. The self-update waits while a program runs in one.
- From T3 Code come ideas, no source code, so no notice is owed. Its licence is MIT.
