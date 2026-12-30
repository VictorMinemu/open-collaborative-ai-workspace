# ADR-0183 · The agent tries another way before it gives up, and works on whole answers

**Status** Accepted. Extends [ADR-0161](0161-the-agent-does-it-and-sets-ocw-up.md) (guidance) and amends the 07.4 rule on
what a connector's answer keeps.

**Date** 2026-12-29

## Context

Asked for figures held in a connected service, a personal agent got lost between a CSV and an Excel file and gave the
problem back to the person. They expect it to try two or three ways and to come back with the result.

The guidance says that the agent does the work, but nothing about a failure. The tools also pushed it to give up:

- An answer over 32 KB was cut. The only sign was "Result truncated by the workspace" after the last line, without the
  real size or a way to get the rest. The rest was dropped, so no code could count it.
- A text file inside an answer (a CSV export) was replaced by "resource omitted".
- An error or a timeout read "Try again later". That is a reason to stop after a read, and an invitation to repeat a
  message or a payment that may have gone out.
- An answer over 4 MB was a bare service error.

## Decision

### Two lines of guidance

`autonomy-guidance.ts` adds, in the owner's private turns and naming only that turn's tools:

- **Up to three really different ways** before reporting a failure: other arguments, page by page, another tool, the
  sandbox, the browser. The result comes without the story of the attempts, and says when it is partial. If nothing works,
  one or two sentences say what is missing and what the person can do.
- **Data with code, never by eye**, checking rows and totals.

A refused permission, a person's no, a waiting approval, a robot check and a limit are answers, not failures. A change with
no clear result is checked and never repeated blind. These are instructions to the model. What it may do is still decided by
the API at every call, as before.

### A cut answer says so first

The notice comes before the content, with both sizes and what to do next. The API keeps the whole text only while it
answers the call.

### The whole answer goes to the personal agent's own sandbox

When an answer is cut, the API writes the whole text to `connector-results/` in the agent's sandbox and names the file. No new
tool, permission or package: the sandbox already reads JSON, CSV and Excel (ADR-0043).

- **Only a personal agent answering its owner.** Nobody else reads that workspace. A team bot's is read by everybody it
  answers, so its answers are only marked. The same goes for private helpers and runs for a colleague (ADR-0151).
- **It is one `ocw_sandbox_write`** through `runSandboxCall`: the switches, the 40 calls of the turn, the organization's cap
  and the activity step apply. If a rule asks a person before sandbox writes, nothing is written and nobody is asked.
- **Same text, same redaction** as the part the model reads. Credentials are removed before the cut.
- **It stays outside content.** The connector call has already marked the turn, and reading the file marks any later one.
- **Audited** as `sandbox.connector_result_saved` with ids and size, never a name, a path or content.
- **Bounded**: 15 seconds, and the newest 40 files. Older ones in that folder are deleted, so the agent's disk does not fill.
- If it cannot be saved, the answer is the cut one with its size. The connector call never fails because of it.

An API connector's body over 256 KB is not read whole, so it is never saved: a part must not pass for the file.

### Text files inside an answer are read

They are text of the same service, with the same redaction, limit and mark. A binary file or a link still becomes a note, now
with its media type and never its address.

## Consequences

- About 230 more tokens in each private turn, and fewer from repeated pages of a long list.
- A personal agent's sandbox now holds copies of its owner's service data without the agent choosing to write them. Its owner
  sees them in Files and can delete them.
- The cell waits up to 55 seconds for a connector call instead of 35.
- Excel files that a service returns as binary are not saved. The API cannot remove a credential from inside them. The agent
  asks for text or downloads them with its browser.
- `eval/does-it` has cases for a cut answer, a spreadsheet, an uncertain send and a no. It is opt-in and was not run
  against a model for this decision.
