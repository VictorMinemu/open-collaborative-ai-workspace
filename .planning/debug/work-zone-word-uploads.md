---
status: resolved
trigger: "Work Zone reports that workspace policy blocks .ocw/uploads when asked to use an attached Word document."
created: 2026-12-15
updated: 2026-12-15
---

## Symptoms

On v0.6.1, attach a Word document and ask the session to use it as a base. The runtime should be able to
process the copy placed by ADR-0045. The reported response requests a manual copy to another project folder.

## Current Focus

The shared shell filter matched every occurrence of `.ocw/`, including project attachments. Claude Code
denied the call and Codex declined approval requests before the normal decision could run.

## Resolution

Check each literal upload against the session's real directory and shared file policy. Preserve the other
secret checks and ordinary approval decisions. Refuse other device paths, missing targets and symlinks.

Six failing regression cases on v0.6.1 passed with the fix. A smoke test generated a Word file with a
space in its name, checked the extraction command against the policy and confirmed the document text.

## Follow-up in 0.6.3

A second report showed a legacy Word attachment still described as blocked. The exact tool command and
the device version were unavailable. ADR-0064 removes the dependency on recognizing shell syntax for new
files. The daemon regression covers the original offer, a filename with spaces and accents, the actual
path shown to the model, the copy decision and a byte-for-byte copy.
