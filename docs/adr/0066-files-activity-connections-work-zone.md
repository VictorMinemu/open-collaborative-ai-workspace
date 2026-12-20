# ADR-0066 — Files, activity, connections and Work Zone by the agent

## Status

Accepted

## Date

2026-12-13

## Context

People want to review a spreadsheet, see how an agent reached an answer, recover a changed file and authorize a
specific account or project from the same conversation. Each source already has an owner and an audience. A
preview, saved copy, activity report or proposal can outlive the rights that existed when it was created.

This decision extends ADR-0026, ADR-0029, ADR-0058, ADR-0061 and ADR-0063. It supersedes none of them.

## Decision

### Read the source before serving a preview

Resolve the viewer's reference in the owning module on every request, including cache hits and range requests.
A missing, unknown or unreadable file has one response. Scheduled, Connectors and Skills appear as separate,
read-only card roots. The same safe projection supplies the structured card and its text view. Changes belong
on the owner's page. Credentials, private notes and tool arguments stay out of that projection.

The browser parses bounded delimited text and JSON, and plays media with native controls. The API limits a
sandbox media chunk to 2 MiB. The spreadsheet exception to the HR-only exceljs rule is
`apps/api/src/modules/files/table-worker.mjs`. It uses the pinned library in memory in a bounded child.
One process runs at a time per API instance with four waiting. Its limits include 20 MiB input, 192 MiB
inflated ZIP data, 256 MiB heap, 640 MiB resident memory and 30 seconds. Cells are data. The viewer never
evaluates a formula, follows an external reference or runs a macro.

Only sandboxd can create the one-use converter. It runs LibreOffice from the existing sbx image without a
network, secrets, a bot volume or access to the Docker socket. It converts Word-family documents to PDF and
legacy spreadsheets to XLSX. The broker limits input to 20 MiB, output to 50 MiB, runtime to 60 seconds and
concurrency to two. It removes its own container on every exit path. Without the broker, download remains
available. The API caches derived tables and PDFs in Garage by organization, source digest and kind. They
expire after 30 days without use. Neither a digest nor a rendition id grants access.

### Restore as a checked write

Memory and Skills keep their existing version authorities. Saved text snapshots are private to their owner,
count toward the same quota and retain the union of the last 50 revisions and the last 90 days. Restoring writes
a new head under the current version check and the same secret checks as editing. For sandbox work, sandboxd
keeps bounded pre-images outside the agent's working directory. A manager can inspect and conditionally restore
changes. A command that exceeds the snapshot budget can leave a partial record. The UI reports that limit.
Paths and content travel only on the authorized file routes.

### Explain a turn without disclosing the call

The cell reports starts, finishes and available reasoning through the Agent Channel API. The server derives
labels and outcomes from closed verbs and the turn's decisions. Live activity and the reply share a bounded
step list. Reported reasoning is masked and bounded to 2,000 characters. It is accepted and returned only for
the sole reader, with a fresh access check. Shared turns discard it. It never enters a subsequent model prompt,
a job, audit or a broadcast.

### Intersect account, audience and approval rules

`app.mcp_server_usable` checks the asker against the server audience, including when a bot has its own
credential. An empty audience table for a server means everyone in the organization. A narrower audience
can name a person or units. A proposal binds that choice in the action hash. Narrowing keeps existing sealed
accounts, disables their use and lets their owners remove them. The server page exposes only the viewer's own
accounts, notes and personal policies. Notes are untrusted context for sole-reader turns.

A personal rule adds only a requester approval of `always` or `when_tainted`. It can only tighten the
existing decision. A person can name up to five accounts on a server, with a single default. The server may
require explicit choice when more than one is available. Account labels identify options to the asker. A
stable connection id binds grants, shares and each new credential's authenticated encryption data. Earlier
credentials keep their original authenticated data until replaced. The migration makes the existing account
the default. New approval hashes include the account id. The `legacyAccountlessGrant` compatibility path
accepts an earlier grant only for the default member account. A renamed or newly selected default cannot
redirect a grant that already names a connection.

### Start privately and keep a folder deliberately

A member can use **No project** on an enabled service device with a managed root and support for scratch
folders. The default is off. Only the creator can see the session. At most five live temporary folders per
person and 200 per device are admitted. The daemon owns the mapping below `.ocw-scratch`. A conversion
rechecks project creation and device rights, waits for an idle session, moves the folder under the team,
optionally initializes Git and keeps the session id. A runtime bound to its old directory starts a new thread
with a bounded handoff.

An administrator sets 1–90 days of retention for new folders, default 14. A scan issues one warning in the
last two days. At expiry it archives the session, preserves the record and **deletes the temporary folder
and its contents**. An offline device receives the pending deletion on reconnect. The daemon checks the
registered directory identity and containment again before any move or deletion.

### Authorize the exact project change

The three project tools use the personal agent's owner turns. Outside content closes this path. The cell
may discover targets and propose changes. Only the owner can approve, once, for up to 24 hours. A person
may receive ten create proposals and twenty update proposals per UTC day. Replaying an identical proposal
in the same turn returns its original card. The action binds the person, agent, turn, project, named
recipients, device, source and first prompt as applicable.

Creation uses the ordinary project path, then the device confirms its folder. The API grants additional
teams and starts the optional session as the requesting person. Each follow-up has its own savepoint and
the card reports partial success. A subsequent folder link or team assignment requires project management
rights when proposed and when applied. Realtime carries invalidations. A viewer reads the current card
through the owning module.

## Consequences

Self-hosting needs no new paid service or dependency. A fresh access check can invalidate an open view.
The cache and bounded history trade storage for responsiveness and recoverability. File history is not a
backup. Convert important temporary work before expiry, especially on installations with short retention.
Operator evidence consists of resource ids, counts and closed outcomes. Names, paths, arguments, secrets,
notes and reasoning remain out of audit and job bodies.
