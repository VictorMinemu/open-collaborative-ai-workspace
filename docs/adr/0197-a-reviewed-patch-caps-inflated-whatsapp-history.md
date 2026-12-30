# ADR-0197 · A reviewed patch caps inflated WhatsApp history

**Status** Accepted. Refines [ADR-0145](0145-personal-whatsapp.md) and
[ADR-0170](0170-whatsapp-history-by-the-path-the-phone-announced.md); neither is changed.

**Date** 2026-12-30

## Context

The pinned release `@whiskeysockets/baileys@7.1.0` inflates a member's history without an output limit, both when it
downloads the file (GHSA-9xf3-r85r-v86j) and when the first history comes inside the notice (GHSA-mxpf-29q3-gxf6). We
already refuse a history over 16 MiB compressed and download it only from WhatsApp's media host, but zlib expands about
a thousand to one, so a few kilobytes can become gigabytes. Only the member's own phone or another device of their
account can send a history notice, and each link has its own worker with 384 MiB and no swap, so the worst case is that
member's own worker killed for memory. Release 7.3.1 fixes both with a 256 MB cap, which is above what our worker can
hold, and it is younger than the seven-day floor until 2027-01-01.

## Decision

1. The release runs with one pnpm patch, `patches/@whiskeysockets__baileys@7.1.0.patch`, that stops inflating a history
   once it passes 64 MiB, before decoding it, on both paths. The download is cut at once; the inline payload uses
   `maxOutputLength`. The error carries `ocwHistoryTooLarge`.
2. The worker counts that refusal as `refused_size` and treats the history as lost, as for any other refused history:
   the names fallback of ADR-0180 still runs, and the link stays.
3. The release receipt (`infra/messaging/release.json`) binds the patch file and its sha256. The review fails closed if
   the lockfile records another hash, another patched package, or none, or if the file on disk differs. The image copies
   the patch before the review and into the production install.
4. The patch is the only one on the release. A later release carries the cap forward in its own reviewed patch until
   the release's own cap is at or below what the worker can hold.

## Consequences

- A history that would inflate past 64 MiB is refused instead of ending the worker. A real history that large (well
  over 16 MiB compressed today) would also be refused; none has been seen.
- The release is no longer byte-for-byte the registry archive. The receipt still checks the archive, and the patch is
  reviewed beside it.
- The 7.3.1 upgrade is a separate review after 2027-01-01 and must rebase this patch.
