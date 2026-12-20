# ADR-0084 · Authenticate desktop releases independently of the feed

**Status** Proposed. [ADR-0046](0046-desktop-app-self-update.md) remains in effect.
Its unsigned-update deviation can be superseded only after independent publisher
approval, protected signing and installed upgrade evidence on every supported target.

**Date** 2026-12-15

## Context

A release writer can change both a file and its checksum in GitHub Releases.
A checksum protects transport integrity. An independently held signing authority
must authenticate the permitted product, target and exact bytes.

## Decision

Keep the canonical repository, platform-specific factory, explicit daemon hold
and quit-time install. Packaged clients ignore test variables. Only an unpackaged
test may use the existing loopback feed. Production verification currently has an
empty trust set. Checks refuse updates until reviewed public pins are provisioned
independently of the feed. No environment variable, GitHub asset, local preferences
file or update manifest supplies trust.

The release client accepts a strict `ocwReleaseProof` string in the platform's
`latest*.yml`. The string is at most 8,192 UTF-8 bytes and must equal the
compact JSON serialization of an object containing `manifest` then `signature`.
Field order is part of version 1. The manifest contains `schema` (1), `product`
(`dev.ocw.desktop`), `channel` (`stable`), `algorithm` (`Ed25519`), `keyId`,
`platform`, `arch`, `version`, `issuedAt`, `expiresAt` and `files` in that
order. Each file has `name`, `size` and a canonical padded Base64 `sha512`.
An embedded AppImage blockmap may additionally carry `blockMapSize`.
Names, order and cardinality are fixed per platform by `releaseLayout`.

| Platform | Automatic | Manual | Companions |
| --- | --- | --- | --- |
| macOS arm64 | ZIP | DMG | ZIP and DMG blockmaps, macOS resource manifest |
| Windows x64 | NSIS setup | None | Setup blockmap, Windows resource manifest |
| Linux x64 | Writable AppImage | Debian package | Embedded AppImage blockmap, Linux resource manifest |

The producer reads the final signed or sealed outputs. Each release must carry
the platform's exact `OCW-v<version>-<target>.resources.json` copy of the
authenticated package resource manifest. The protected package job must prove
that this copy matches the embedded resource manifest before approval.
Representing the copy by digest authenticates its bytes. The package and OS
verifiers separately check what those bytes describe.

The signer receives the 64-byte SHA-512 digest of the ASCII domain
`ocw/desktop-release/v1`, one zero byte and the compact UTF-8 manifest JSON.
It signs the raw digest using Ed25519. Encode the signature and DER Ed25519
SubjectPublicKeyInfo public pins as unpadded Base64url. The key identifier is
lowercase hexadecimal SHA-256 of the DER. The independent signer must match
the request to an already approved digest for the sealed build. It must never
offer arbitrary signing to the release writer. The producer verifies the returned
signature and checks the final files again before returning an authorized feed.

Client versions use three canonical decimal components without prerelease or
build suffixes. A client accepts only a strictly newer release. Check exact
target, names, sizes and hashes, then verify the downloaded file before native
preparation. Disable differential downloads pending independent qualification
of those paths. Preserve the platform's existing manual fallback rules.

### Authority and lifetime

- The publisher approves the OS identities, protected signer policy and
  release keys out of band. A pin has the `desktop-release` role, an explicit
  target set, an inclusive stable version range and an active time interval.
  Keep signing keys outside the repository and outside the release job.
- The release writer may publish already approved files and their proof.
  A separate evidence reviewer checks the native publisher, final hashes,
  installed version transition and recovery. Neither role has signing authority.
- Unix times are integer milliseconds. The complete proof interval must lie
  inside its pin's validity and last at most 31 days. Reject future issuance,
  expired proofs, duplicate key IDs, unknown or revoked keys and missing pins.
  Expiry is exclusive and requires a trustworthy system clock.
- Rotate by shipping a reviewed overlap of old and next public pins while the
  earlier key remains valid. Sign the transition with a key the installed
  client already trusts. After migration, remove or revoke the old pin.
  A revoked ID takes precedence even during overlap.
- On compromise, stop publication, disable the signing principal and revoke
  its ID in the independently distributed trust set. Use an uncompromised
  preinstalled key for recovery or require a publisher-verified manual upgrade.
  A client with an old embedded set cannot learn immediate revocation from
  a compromised feed. Do not promise remote revocation before the set changes.

## Consequences

Unsigned development inspection cannot produce a release proof. The first
transition from an unsigned client requires an authenticated manual distribution
decision. Record it separately from signed predecessor-to-successor evidence.
Release qualification still needs platform signing, notarization where applicable,
resource verification, cache and replacement controls, independent installed
upgrades and rollback evidence. Synthetic tests establish only the local protocol.
