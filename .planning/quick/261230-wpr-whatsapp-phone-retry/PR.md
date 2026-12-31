## feat(messaging-whatsapp): ask the member's phone again for its message we could not decrypt, off by default (ADR-0193)

**Stacked on #281** (`fix/whatsapp-owner-reads`, which carries #272's reviewed patch and ADR-0201's `frames: 3`).
Merge after #281.

The pinned release answers a `peer` message of the member's own phone that it cannot decrypt (history notices, the
contacts key, history answers) with a `peer_msg` receipt, which tells the phone it arrived, so it is never sent again.
Every release up to 7.3.1 does the same, a rule taken from whaileys `eca5918cf3` ("since it never works"). whatsmeow
does ask again and, since `359e39387a`, marks that retry `category="peer"`; Baileys never did. That this mark is why it
"never worked" is an **inference**, so this ships **off**.

### What changes

- The reviewed patch (`patches/@whiskeysockets__baileys@7.1.0.patch`, same file as #272) adds an opt-in path in
  `messages-recv.js`: with `ocwPhoneRetry`, a `peer` message from the member's own device that could not be decrypted
  gets a retry receipt with `category: 'peer'` (count 1, then count 2 with a pre-key bundle) instead of `peer_msg`. A
  third failure gets `peer_msg` again. Never a placeholder resend, never a session recreation. A retried id that later
  decrypts writes "ocw phone retry answered".
- Worker: `ocwPhoneRetry` only on a personal socket and only when the start frame says `phoneRetry: true`; the trace
  words `phone_retry_sent` and `phone_retry_answered` are `frames: 3` words (ADR-0201): `PERSONAL_TRACE_V2` drops them
  for an API that announced `frames: 2`, and an API from before ADR-0190 never gets them.
- Contracts: start frame `phoneRetry: z.literal(true).optional()`, personal only; the two trace words.
- API: `OCW_MESSAGING_WHATSAPP_PHONE_RETRY` (`off` | `on`, default `off`) puts `phoneRetry: true` in the personal start
  frame, only in a `frames: 3` start. ADR-0201's fallback start for an older worker image (`frames: 2`, no `holdLive`)
  never carries it, so such an image, whose strict parse would refuse it, still starts. `compose.yaml` passes it to the API with default `off`.
- Review: release.json patch sha256 (`e1b2faee…`), closure and receipt digests updated; reason `phone-retry` added.
- ADR-0193; docs/MESSAGING.md.

### Operator setting

`.env.example` could not be edited from this session (blocked by a local deny rule). Please add, next to the other
messaging settings:

```
# Ask the member's own phone again, at most twice, for its message that could not be decrypted (ADR-0193).
# Keep off until a supervised phone test in staging.
OCW_MESSAGING_WHATSAPP_PHONE_RETRY=off
```

### Tests

- Real-release harness (`personal-history.test.ts`), stanzas read from the release's own send trace:
  - off: only `<receipt type='peer_msg'>`, `undecrypted_phone` 1, no retry count (unchanged behaviour);
  - on: three undecryptable copies of one id give retry (count 1, no keys), retry (count 2, with keys), then `peer_msg`;
    both retries carry `category='peer'`; no `<message>` (no placeholder resend); `phone_retry_sent` 2;
  - on: an undecryptable copy then a readable one gives one retry, a `peer_msg` receipt for the readable copy and
    `phone_retry_answered` 1.
  - The on tests failed first on the unpatched path.
- `messaging.test.ts` (start frame and trace words), `env.test.ts` (default off, only off/on).
- Unit: worker, contracts messaging/product, API env: 15 files / 201 tests. `node --test infra/messaging/*.test.mjs`:
  16 pass; `--check-lock` ok.
- Integration (through the lock): `personal-ingest.int.test.ts` 20/20, start frame without `phoneRetry` by default.
- tsc (contracts, worker, api) and Biome clean.

### Not done

- No real phone: whether a phone answers is exactly what the supervised staging test must show.
- No image build.
