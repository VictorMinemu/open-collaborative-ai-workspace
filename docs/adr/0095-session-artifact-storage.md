# ADR-0095 · Encrypted Work Zone session artifacts

## Status

Proposed for Phase 12. This decision extends [ADR-0015](0015-object-storage-garage.md) for ordinary session artifacts. Existing attachment uploads and downloads keep their current contract.

## Date

2026-12-16

## Context

[PRD sections 48–51](../prd/PRD.md#49-artifact-upload-pipeline) require encryption before storage and an organization policy for persistence. A presigned PUT can replace its target until the signature expires. A completed upload must therefore point to an independent, verified object.

The initial SSE-C check against the pinned Garage v2.4.1 fixture signed Host, length, type and the three customer-encryption headers using the existing SDK checksum settings. The URL contained no raw encryption key. The transport check failed before any key was transmitted. The supported [proxy](../../infra/caddy/Caddyfile) forwards to Garage over HTTP, and [Compose](../../compose.yaml) also uses HTTP for the internal S3 endpoint. Either hop disqualifies a scheme that sends customer keys to Garage. Encryption, destination-key copy, ranged reads and recovery under SSE-C remain unqualified.

## Decision

Default persistence to disabled. Require protected storage in both enabled and encrypted-only modes. Sensitive sessions remain relay-only. Use a 30-day default retention with integer overrides from 1 through 3650 days, including 7, 30 and 90. These bounds and the default are implementation choices.

Use a fresh 32-byte AES-256-GCM data key per staging attempt. A host creates a fresh 12-byte random nonce for each encryption. The binary object consists of one version byte (1), the nonce, the ciphertext and the full 16-byte tag. Its exact length is the plaintext length plus 29. The authenticated additional data is the UTF-8 encoding of the compact JSON array

```text
["ocw-session-artifact",1,"aes-256-gcm",organizationId,sessionId,transferId,sizeBytes,sha256]
```

Use canonical IDs, a nonnegative integer byte count and lowercase SHA-256 hex. Bind the sealed key to the same data, its staging ID and the session artifact key purpose. Retain only an opaque sealed-key reference with the owner record. The authenticated runtime request may carry transient attempt material. Never put a wrapping key on a host or put key material in S3 headers, URLs, telemetry, events or jobs. Keep the signed PUT itself out of storage and logs.

Require a trusted HTTPS origin for `OCW_S3_PUBLIC_URL`. Validate the certificate and destination on the host and refuse redirects. Preserve the public Host, content length and `application/octet-stream` through the proxy. Sign for that origin with both SDK checksum options set to `WHEN_REQUIRED`. Allow private HTTP on the internal `OCW_S3_ENDPOINT` only for this envelope, where every object byte crossing that hop is protected. The default public HTTP URL leaves publication disabled.

Use a fresh, opaque staging name and a separate server-only destination per copy in the private bucket. Record ownership before signing and before copying. Verify the frozen candidate, including the version, full bounded length, authentication tag and plaintext digest, before returning even a range. The server rechecks the reader's authority. Give readers no object-store GET URL. Content inspection and publication remain separate steps.

## Consequences

Authentication requires a bounded whole-object read. Limit concurrent transfers at admission and keep the decryption key available through retention. Cleanup must cover late replacement of staging bytes through PUT expiry and abandoned private copies. A lost key or invalid object prevents release.

The fixture uses an in-memory root with the existing seal and open functions. A fresh storage client in this fixture establishes object recovery only while that root is present. Production key storage, recovery across a service restart, the real daemon uploader and the final Compose rehearsal are separate qualifications. Keep the feature disabled until its required checks pass.
