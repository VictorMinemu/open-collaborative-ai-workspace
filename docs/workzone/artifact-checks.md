# Work Zone artifact checks

Publication starts with a person selecting one host file in a live session. Editing, mentioning or attaching a file to a prompt does not start publication. This policy covers ordinary session documents. Sensitive sessions stay relay-only under [ADR-0095](../adr/0095-session-artifact-storage.md).

## Accepted documents

| Name suffix | Exact declared type |
| --- | --- |
| `.txt` | `text/plain` |
| `.md`, `.markdown` | `text/markdown` |

Suffixes are case insensitive. Reject missing, contradictory and parameterized declarations. Both the runtime and the server can call `sessionArtifactContentType` and `inspectSessionArtifact` from `@ocw/contracts`. A manifest records the plaintext type. The protected object uses `application/octet-stream`.

The device accepts at most 1 MiB (1,048,576 bytes) per document. Apply any lower live server limit. The bound allows a complete in-memory inspection without a plaintext file on disk. Empty documents are eligible. The entire document must decode as UTF-8, including characters split across reads. A UTF-8 byte order mark is allowed. Tab, carriage return and line feed are the only accepted control characters.

Reject binary files, archives, PDFs, images, Office documents, scripts, executable files and other unsupported types. Reject POSIX execute bits even on an otherwise eligible document. Under an allowed name also reject recognizable executable and container headers, script prefixes, raw markup and active link schemes. The checks are conservative and can reject notes containing these examples. They cannot establish that arbitrary content is harmless. There is no malware scanner in this policy. Keep accepted text inert and use the existing safe Markdown renderer for any preview.

## Selection and authorization

The daemon must obtain an authenticated claim for this command before preparing a source. Use the active session's original checkout reservation and inventory generation. Resolve the selected relative name through the existing Work Zone path policy. Require the canonical root and stored spelling. Refuse links, multiple names, reserved names, denied paths, ignored entries, nested checkouts and non-regular files.

Keep one read-only descriptor open. Compare both the descriptor and its current name with the inventory proof over the generation, selected path, expiry, device, inode, size and nanosecond timestamps for creation, change and modification. Recheck the original registration, lease and proof around reads and transfer. Source replacement, cancellation and expiry stop the operation.

After containment and before reading any bytes, require an authenticated decision for this transfer, session, generation, selection identity and policy revision. Disabled storage denies publication. Both enabled modes require encryption. Use the earliest command, selection and policy deadline. A policy reply cannot extend the command. Close the descriptor on every outcome.

## Inspection and protected transfer

1. Read the bounded document in chunks of at most 64 KiB. Compute SHA-256 over those exact bytes.
2. Decode and inspect the entire document together. Run the shared `detectSensitive` detector and refuse any `hasBlockingFinding` result, even across a chunk boundary. Warning-only findings keep their existing severity. Keep all samples and findings local. A missing, failed or late required check prevents transfer. The synchronous inspection has a two-second elapsed-time budget checked before accepting its result. This bound discards late results without interrupting the detector mid-call.
3. Give the protected uploader a frozen manifest and a single-use stream over the checked snapshot. Revalidate eligibility when the uploader pulls bytes, including after it obtains signed instructions. Pass the supplied abort signal to all transport work. Consume each borrowed chunk before requesting the next one. The source clears its buffers on release. The encryptor must clear its own transient buffers.
4. Recompute the digest over the consumed input. Reject incomplete, repeated or altered streams. Revalidate the descriptor, current name and selection before allowing confirmation. Public failures carry only a fixed `SessionArtifactFailure` code.

A successful preparation permits a separate completion request. Publication still requires server verification of an independently frozen, authenticated object, fresh source and audience authorization, and a matching completion receipt. Apply the shared document checks again to the verified plaintext. Keep the existing attachment and bot file policies separate.
