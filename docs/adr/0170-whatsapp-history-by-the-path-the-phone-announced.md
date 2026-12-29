# ADR-0170 · WhatsApp history from the reviewed host, by the path the phone announced

**Status** Accepted. The ADR-0070 review that [ADR-0145](0145-personal-whatsapp.md) asked for in its consequences, in case
WhatsApp gave a media host other than `mmg.whatsapp.net`.

**Date** 2026-12-29

## Context

The first real link of a member's phone ended "connected and synced" with no chats. Run against the pinned release, the
worker lost the history in three ways:

- After sign-in WhatsApp gives each session a regional media host (`media-….cdn.whatsapp.net`) and the release asks that
  one first. The transport refused every host but `mmg.whatsapp.net`.
- The transport recognised an archive by a guessed path (`/v/t62.7114-24/….enc`). WhatsApp also uses others (`/o1/v/…`).
- One history brings two keys per contact in one write, and the controller takes 1,024 changes. A phone with more than
  about 500 contacts lost its link.

The release only logs a failed download, and WhatsApp does not send the archive again. So the member waited for chats that
could not arrive.

## Decision

1. **No new host.** A request for any `*.whatsapp.net` media host goes to `mmg.whatsapp.net`. The archive's path is the
   same on every media host. The regional host is never resolved or dialled, and the egress allowlist does not change.
2. **The exact path, not a pattern.** In personal mode the transport lets through only the paths of history notifications
   the worker accepted (their type and size are checked first). A path must be plain: no dot segments, encoding tricks or
   second slash. At most 256 are kept, in memory. Company links and every other kind of media stay refused.
3. **Inline history has the archive's bound**, 16 MiB instead of 256 KiB: the phone sends a small account's first chunk
   inline.
4. **Keys are written in batches** the controller accepts, each with its own revision.
5. **A missing history is said.** A failed download reports the history as unavailable. A pairing waits up to five minutes
   for the first history instead of one, and reports it as unavailable when none came. The chat list then says so and how
   to try again.

## Consequences

- A member whose link lost its history must disconnect and link again.
- That `mmg.whatsapp.net` serves the path of every region is what other clients of this protocol rely on. It is not proved
  here with a real account. If one is refused, the member now reads that the history did not arrive.
- A pairing without history holds a worker slot four minutes longer.
