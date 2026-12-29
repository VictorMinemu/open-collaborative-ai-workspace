# ADR-0171 · Failures and thinking in the Work Zone timeline

**Status** Accepted. Supersedes, in [ADR-0053](0053-work-zone-timeline.md) § 4 only, thoughts as members of a work group,
the two-line clamp of a thought, the thought in the live block and the "Thinking" row of a group without text. The rest
of ADR-0053 stands.

**Date** 2026-12-29

## Context

The owner saw failed tools that did not say what they were doing, and thinking mixed into the tools. In the code:

- A tool row said a name, "Tool started" and "Failed". The words that would explain it never reach the web: the daemon
  drops a tool's output and first error line (`forwardEvent`), the API stores and serves only the kind and the outcome
  (`sharedSessionEvent`), and the web drops both again for older records. Tests hold this for every reader. It keeps
  arguments, results and private file names out of a timeline that people without `terminal.view` can read.
- Terminal commands (`command.*`) were in the stream, with their exit code, and never drawn.
- Thoughts sat inside "Read 4 files, ran 3 commands", cut to two lines with no way to read the rest.

T3 Code was read for ideas (a label by status, a quiet failure mark, a thought as its own row). No code was copied.

## Decision

1. **The privacy boundary does not move.** No new field, no new event and no change on the device or in the API. The web
   says more with what is already shared: kind, times, outcome and exit code.
2. **A row is a sentence by its status**: "Running a command", "Ran a command", "A command returned an error"; "Could not
   edit a file"; "A tool failed" for a kind the API does not name. The words live in `tool-words.ts`.
3. **A failed row says why without opening it, or says that this is not kept**: "Exit code 1. Its output is not kept in
   this timeline.", "Why this file edit failed is not kept in this timeline." Opened, a row gives its start, how long it
   took and what is not kept.
4. **Terminal commands are rows**, in the timeline, its groups and Activity.
5. **A group counts its failures in its text**: "Ran 5 commands · 1 failed". A command that returned an error is muted,
   because an exit code is often an answer (a search without matches). Other failures keep the red mark. The turn's own
   fold ("Worked for …") stays as it was: the answer below it says how the turn went.
6. **A tool its turn ended without an answer for "did not finish"**: it neither spins nor claims an outcome.
7. **A thought is a row of its own, in its real order, never in a work group**: "Thinking" while it is the last thing the
   running turn did, "Thought" afterwards; one line that opens to all the text of the event. Consecutive thoughts are
   one. A thought without text is a row only while live, and never splits the work around it. Verbose shows thoughts
   open; Summary leaves them out.
8. **A long run stays short**: of more than 8 consecutive thoughts and groups, the last ones stay and the rest is one
   row, "Earlier: read 8 files, ran 4 commands · 1 failed", that opens in place.

Who may read a session's thoughts is unchanged, and so are connector rows (ADR-0117): the service, the action and a fixed
sentence, never what the service answered.

## Consequences

- Stored sessions read the same way at once, with any device version. An older web is unaffected.
- The timeline still cannot say which command, file or error it was. Doing so needs its own decision: which readers see
  it (for example those with `terminal.view`), whether it is stored or only live, and how private file references are
  kept out. A helper's command stays "Command started" on the device for the same reason: the API would drop it.
