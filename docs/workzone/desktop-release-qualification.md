# Desktop release qualification

A desktop release needs three authenticated native builds and three independently observed upgrades. A published tag alone does not establish that installed clients can update. Keep DESK-04 open until the release owner has reviewed every required row.

**Current status.** Production release keys, the macOS team, the Windows publisher and the private provider integrations are unconfigured. The protected commands refuse to proceed. The local fixtures prove comparisons and refusal behavior only. They issue no installed result. The trust change in [ADR-0084](../adr/0084-desktop-release-trust.md) remains proposed.

## Boundaries

The existing [release workflow](../../.github/workflows/release.yml) retains its tag, dispatch and pull request filters. It has no public intermediate artifact channel. Protected jobs require independent environment approval, dedicated ephemeral runner groups restricted to this reviewed workflow and a separate identity for each role. A label or a job environment name alone provides no isolation.

| Stage | Execution and evidence |
| --- | --- |
| Ordinary desktop | Hosted machines use the public, pinned Node archive for their own target. The build and the loopback updater test have read-only access, no signing principal and no release authority. This test never installs an update. |
| Source review | Select the canonical repository, a protected stable tag or an authorized dispatch from protected main, the exact source commit and the workflow commit. Check the runtime version and dispatch floor. The independent provider must also verify the protected tag resolves to that approved source. |
| Native signing | The three signing runners use reviewed local inputs and a protected, non-exportable signer. They verify the production package before submitting an immutable private delivery. They have no release-write permission. |
| Publication | A separate machine reads all three private deliveries. Only this job can write releases. It creates a fresh draft and refuses to replace assets. The independent draft check runs without the writer token. |
| Installed observation | A new runner for each native target observes the ordinary installed application through the OS and an independent test API. It has no signer, publication permission or feed override. |
| Release review | An independent, read-only machine checks the immutable delivery and protected observation for each target. A missing, skipped or failed row blocks qualification. |

Protected machines need Node 24.22.1, pnpm 12.8.1, an offline store matching the frozen lockfile, the reviewed Electron and platform tools and the [standalone runtime inputs](../adr/0082-standalone-desktop-runtime.md). The signing runner provisions `OCW_NODE_ARCHIVES` locally using the reviewed archive set. Never pass a signing key, observer credential, mutable tool path or evidence through a workflow input. Keep the build, signer, publication, observer and reviewer identities separate. Reject an unapproved source or workflow before any protected job can access a provider.

## Admission and private transfer

The owner must first enable immutable releases and protected tag rules and approve stable public release pins, the Developer ID team, notarization service and the Windows certificate. Preserve independent review of signer policy, target and version ranges, expiry, rotation and revocation. The gate accepts one reviewed implementation per role in `release-gate.mjs`. No environment, downloaded code or file can register a provider. A missing input returns status 3 from the gate. Invalid requests or inconsistent evidence return status 1.

Every provider authenticates its caller and checks the repository, tag, approved source and workflow commits, run, attempt and target against protected policy. The signer authorizes a bounded manifest and signs only the approved digest request. The store commits bytes and inventory together exactly once. A read provider independently authenticates the producer, checks that publication is immutable and retrieves the corresponding version into a new private directory. Never use a mutable alias or share a temporary path between machines. The inventory binds the target, application archive, executable and publisher to every allowed filename, size and SHA-512 value. A new attempt cannot reuse earlier observations.

The native job checks the Node executable and license, ASAR and fuse policy, external tree, sealed native helpers and the matching resource manifest. It then verifies the serialized signed channel and all final files again. The private inventory includes the exact release names below in addition to the matching resource manifest and channel.

| Target | Required delivery | Automatic installed transition |
| --- | --- | --- |
| macOS arm64 | ZIP and DMG with both blockmaps, Developer ID checks and stapled tickets | Installed application through the ZIP |
| Windows x64 | NSIS installer and blockmap, pinned publisher and trusted chain and timestamp checks | Per-user NSIS |
| Linux x64 | AppImage and Debian package with both detached signatures | Writable AppImage only |

Before publication, the upgrade and recovery drivers run in dry mode. The writer stages only the sixteen desktop assets, the tagged server installer and the checksum file. It compares the entire downloaded draft with the authenticated inventories and checks the tag, release ID and asset identities again. Existing drafts need explicit owner review. No step overwrites a draft, marks a prerelease stable or moves Latest to an older release.

## Installed acceptance

Only a published, immutable, non-draft stable release actually selected as Latest is eligible. The observer and reader both recheck the canonical repository, release ID, tag, source revision, exact channel URL, feed SHA-256 and payload SHA-512. If the release is unserved, historical or superseded, leave the row open.

For each platform the protected observer supplies the authenticated previous stable release, the identical successor bytes from private transfer, independent distribution trees and a reviewed OS and API runner. It must supply a distinct disposable machine, OS account and fresh synthetic profile for the successful transition and each of six recovery journeys. The driver checks both installations, publisher, source revisions, archive and executable digests. It verifies the stable channel through the normal updater, an idle hold before quit, an OS restart with new process identities, keyring and enrollment continuity, one daemon and one completed queued action.

Exercise interrupted transfer, publisher rejection, a busy runtime, an unwritable destination, failed replacement and failed first restart. Preserve the previous installation or observe rollback, reopen it and complete the legitimate update. The same process must validate both live receipts before the observer attests the result. A dry run, copied receipt, skipped case or another platform's observation cannot satisfy that check. The reviewer must authenticate each distinct immutable job record against the corresponding releases and workflow attempt.

Keep the initial ad hoc to signed migration, manual DMG and Debian installations and other manual-only destinations separate. If no authenticated signed predecessor exists, obtain the authorized migration evidence separately and leave signed-to-signed qualification open. Do not infer it from first installation.

## Failures and evidence

If a row fails, stop qualification. The protected provider retains the bounded failure category, target, release and run references, original and candidate digests, observed recovery outcome and retry status for the release owner. Keep private diagnostics inside the approved evidence boundary. Record only an opaque protected reference in the release review. Never attach profiles, host paths, credentials or raw OS output. A failed installed check does not automatically republish, downgrade, change Latest or certify a recovery. The release owner reviews the affected distribution and any corrective release under the same policy.

Local comparison checks are safe without release permissions.

```sh
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/release-gate.test.ts apps/desktop/src/main/package-security.test.ts apps/desktop/src/main/update-manifest.test.ts
pnpm exec vitest run --project unit --maxWorkers 1 apps/desktop/src/main/release-gate.test.ts apps/desktop/src/main/installed-upgrade.test.ts apps/desktop/src/main/installed-recovery.test.ts
node --test --test-concurrency=1 scripts/release-tag.test.mjs
node apps/desktop/scripts/installed-upgrade.mjs --dry-run
node apps/desktop/scripts/installed-recovery.mjs --dry-run
```
