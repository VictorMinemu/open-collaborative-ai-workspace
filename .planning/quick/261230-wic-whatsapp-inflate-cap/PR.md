## fix(messaging-whatsapp): a reviewed patch caps inflated WhatsApp history at 64 MiB (ADR-0197)

GHSA-9xf3-r85r-v86j and GHSA-mxpf-29q3-gxf6: the pinned `@whiskeysockets/baileys@7.1.0` inflates a member's history
with no output limit, both for a downloaded history and for one sent inside the notice. Our worker already refuses more
than 16 MiB compressed, but that can still inflate to gigabytes in a 384 MiB worker. Only the member's own devices can
send a history notice, so the worst case was their own worker killed for memory. 7.3.1 fixes it with a 256 MB cap
(above what the worker holds) and is younger than the seven-day floor until 2027-01-01, so it comes later on its own.

### What changes

- `patches/@whiskeysockets__baileys@7.1.0.patch` (pnpm `patchedDependencies`): history inflation stops past 64 MiB,
  before decoding, on both paths. The download stream is cut; the inline payload uses `maxOutputLength`.
- `release-log.ts`: that refusal counts as `refused_size` (not `failed_content`); the history is lost as before and the
  names fallback still runs. The link stays.
- `infra/messaging/release.json` binds the patch file and sha256; `package-review.mjs` fails closed on another hash,
  another patched package, no patch, or a changed file. Closure and receipt digests updated.
- Dockerfile copies the patch before `--check-lock` and into the production install; `.dockerignore` lets only that file
  in. CODEOWNERS covers `/patches/`.
- ADR-0197; `docs/MESSAGING.md` notes the patch.

### Tests

- Real-release harness (`personal-history.test.ts`): a 72 MiB-of-zeros history (~70 KB compressed), downloaded and
  inline, is refused as `refused_size`, ends as `history_done` unavailable, and the link stays. Both failed first
  (timeout, no refusal) on the unpatched release.
- `package-review.test.mjs`: new test binds the patch in the lock and on disk; the existing closure test still passes.
- `image.test.mjs`: the patch is in the context and copied before the review and into `/release`.
- Unit: `apps/messaging-whatsapp` 12 files / 90 tests; `node --test infra/messaging/*.test.mjs` 16 pass;
  `package-review.mjs --check-lock` ok; guard `codeowners` and `licenses` ok; tsc and Biome clean.

### Not run

- No image build (`docker build` of the worker): the patch's place in both installs is covered by `image.test.mjs` only.
