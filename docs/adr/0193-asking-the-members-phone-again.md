# ADR-0193 · Asking the member's phone again for a message we could not decrypt

**Status** Accepted, shipped off. Refines [ADR-0190](0190-whatsapp-chats-allowed-after-linking-and-late-contacts.md)
and [ADR-0197](0197-a-reviewed-patch-caps-inflated-whatsapp-history.md); neither is changed.

**Date** 2026-12-30

## Context

The member's own phone sends our linked device messages of its own (category `peer`): the history notices, the key of
the synced collections (contacts), answers to our history requests. Production links count several of these that could
not be decrypted. The pinned release (`@whiskeysockets/baileys@7.1.0`, and every release up to 7.3.1) does not ask
again for a `peer` message it could not decrypt: it sends the phone a `peer_msg` receipt, which says the message
arrived, so the phone never sends it again and the message is lost. A probe against the real release confirmed it: the
only stanza sent was `<receipt type='peer_msg'/>`.

The release took that rule from whaileys commit `eca5918cf3` (2025-10-26), "stop sending retry requests on peer
messages decryption failure, since it never works". Earlier releases (6.7.18) did ask again. whatsmeow, the maintained
Go library, does ask again for every message it cannot decrypt, and since commit `359e39387a` (2025-10-04) marks the
retry receipt for a phone peer message with `category="peer"`. The Baileys retry receipt never carried that mark.

**Our reading that the missing `category="peer"` is why whaileys saw retries "never work" is an inference.** Nothing in
either repository states it, and we cannot test a phone's answer without a real phone.

## Decision

1. The reviewed patch on the release (ADR-0197's file, one patch per package) adds an opt-in path. When the socket is
   created with `ocwPhoneRetry`, a `peer` message from the member's own device that could not be decrypted (and is not
   a missing-keys or no-content stub) gets a retry receipt with `category: 'peer'` instead of the `peer_msg` receipt:
   count 1, then count 2 with a fresh pre-key bundle, as whatsmeow does. After two tries the next failure gets the
   `peer_msg` receipt again, so the phone stops waiting. It never sends a placeholder resend (that asks the phone for
   someone else's message) and never recreates a session.
2. Only a personal worker can turn it on, and only when the API's start frame says `phoneRetry: true`. The API says it
   only when the operator sets `OCW_MESSAGING_WHATSAPP_PHONE_RETRY=on`; the default is `off`. An org inbox never does.
3. The patch writes two fixed sentences with no context; the worker counts them as the trace words `phone_retry_sent`
   and `phone_retry_answered` (a retried id that later decrypts). They reach the API's progress and closing audits like
   the other ADR-0190 words, and an API from before this ADR never receives them.
4. It ships off. It is turned on in staging only for a supervised test with a real phone linked by its owner, and in
   production only if that test shows `phone_retry_answered` above zero and no harm to the link.

## Consequences

- With the setting off, nothing changes: the same `peer_msg` receipt, the same stanzas.
- With it on, a lost phone message costs at most two extra receipts. If the phone ignores them, the result is what it
  is today, about ten seconds later; the counts say whether it answers.
- The release is patched in one more place, reviewed and bound by sha256 with the inflate cap. A later release must
  carry both forward or drop this one if it fixes the rule itself.
