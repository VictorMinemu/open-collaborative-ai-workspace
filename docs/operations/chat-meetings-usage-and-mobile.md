# Chat, meetings, usage and mobile

This guide accompanies [ADR-0075](../adr/0075-chat-meetings-usage-and-mobile.md). Use the normal self-hosted stack, migration service, object store and job workers. No external accounts are required for ordinary chat, copy, reply, pinning, export, viewing personal measurements or a foreground inbox. Model calls, connector reads, audio and operating-system alerts have separate prerequisites.

## Start with optional services off

Leave `OCW_INCOGNITO_REVIEWS` empty. Leave dictation unconfigured, enroll no meeting accounts and supply no push credentials. Sign in with a synthetic workspace member. Incognito chat should explain why Start is disabled. Meetings should offer account management, and Upload audio should explain why processing is unavailable. Approvals, Notices and Your usage should still open. If the organization has already configured a service, test the empty state in an isolated deployment.

## Review private processing

Review the gateway, processor, any proxy, logging, tracing, storage, backups and contractual retention **before** enabling a model. A request flag cannot prove that a provider keeps no content. Disable request and response body capture at every hop. Include a review only if all hops meet that condition. Keep supporting evidence with the operator.

Set `OCW_INCOGNITO_REVIEWS` to a JSON array of reviewed records. Each record names the exact `provider`, canonical HTTPS `endpoint` without credentials, query, fragment or trailing slash, and `modelId`. Set `location` to `self_hosted` or `remote`. Supply short public plain-language `processor`, `retention` and `basis` descriptions and a UTC `validUntil`. Set `providerStoresContent`, `proxyStoresContent` and `tracing` to false only after verification. Never include keys. Review every endpoint or model change independently. Apply the same configuration on every API replica. A missing, mismatched or expired review prevents use. A synthetic loopback declaration is reserved for local fixtures.

A private session lasts at most **30 minutes** from the server opening time. It allows one generation at a time. Each request includes at most 32 entries of alternating text, 16 KiB per entry and 64 KiB total UTF-8, subject to the actual model context. Output is capped independently. A confirmed Stop cancels only the current generation. End closes the session. A broken stream or failed provider call also closes it, even when a second window is still connected. Leaving, hiding or losing authorization removes the protected view. No messages are recovered after a refresh. Numeric usage and minimal lifecycle records remain. A recipient may have seen or copied prior output. Physical memory erasure and remote deletion on a disconnected client cannot be guaranteed.

## Export and delete

Export creates a bounded snapshot of current readable messages, including threads. Access and revisions are checked again before release. Finish pending work before retrying an export that changed during preparation. The limits are 5,000 messages, 8 MiB of rendered text, 32 MiB of output and 500 PDF pages. The PDF worker has 30 seconds. The image includes licensed local fonts with pinned digests. Unsupported glyphs can appear as code points. Linked resources are never fetched.

A download or Saved file is an independent copy. Later edits, revocation and deletion of the source do not update it. The owner must delete the copy separately or use the existing Files review to share it. Normal personal quotas apply. If rendering or object storage fails, resolve the original error and retry with the same save request where appropriate.

## Select a source and review minutes

Use a workspace-approved read-only connector with the required recording or calendar capabilities and a personal account. The member explicitly selects the account and a specific recording or calendar. A second account with the same display name is a separate source. A Plaud recording must already have a complete transcript. This feature cannot start a recording or request Plaud transcription. If access changes, reconnect the selected account and reselect the source revision. Never grant a broader connector permission to recover a missing result.

For local audio choose the organization's supported dictation engine, including self-hosted Whisper when configured. The browser accepts 16-bit PCM WAV at 8–96 kHz, mono or stereo, up to 230,400,044 bytes. It supplies ordered 16 kHz mono frames in at most 24 parts of 300 seconds, up to two hours. A compressed or incomplete file requires a valid WAV export. Audio and transcript stay transient. Discard incomplete work when leaving. A retry is an explicit processing request and can incur new transcription usage. Check an uncertain result first. The intake expires after 15 minutes of inactivity, with a three-hour upper bound.

Select a permitted model to generate minutes. Check each claim and citation before saving. An explicitly saved structured draft remains private for at most **30 days** after its last explicit save. Delete it earlier from Reviewed drafts. Deactivation, expiry and loss of source access prevent further use. Publication requires the owner to select fields, inspect the exact text, project channel and audience, and confirm within five minutes. Changed text, audience, revision or permission requires a new preview. A published channel copy follows channel retention. No automatic assignments or attendee access are created.

## Calendar and reminders

Preparation and the 10-minute reminder are separate opt-ins. A specific event can override a calendar default or return to inheritance. Manual preparation works with scheduling off. The scheduler refreshes the account and occurrence. It attempts preparation at T−15 minutes or on the next eligible tick before start. It may deliver one reminder from T−10 minutes until the start, even if a model is unavailable. No timed alert is sent for date-only events. A move, cancellation, permission change or unsubscribe invalidates old work.

Use Notices to mute, snooze or choose digest delivery. Reopen a current event to see its brief and accessible sources. A private brief expires at the event end, or after 24 hours from start without an end. Withdraw the account if access is no longer appropriate. If updates are missing, check the selected account, timezone, source capabilities, current permissions, latest successful sync and the `meeting.due` queue before retrying.

## Reconcile usage

Your usage shows personal UTC activity over at most 90 days. The active daily budget is independent of filters and date range. Compare model calls to invocation receipts and policy counters to the matching unit and period. A generation, a model call, a subscription allocation and a transcription duration measure different things. Crossing 80% or 95% may generate a personal notice. A jump past both produces the higher warning.

An aggregate or partial runtime report does not establish individual call counts. A missing observation, estimated amount, unknown price or unsettled attempt must remain distinguishable from measured zero. A subscription or self-hosted engine does not establish a monetary rate. Investigate uncertain dispatches before requesting new work. Preserve the original payer, day and price reference.

## Phone and private alerts

Native acceptance is pending until the integrated Agent web check and each installed platform pass. Keep the foreground inbox available through the web when a platform is unavailable. A phone must use the configured first-party HTTPS workspace and reauthorize on wake. Never treat a notification as an approval or a source of item details.

Notification consent is per installation. Ask only after the member chooses Enable. A denial or missing provider leaves foreground refresh available. APNs and FCM signing material belongs in an operator SecretReference. Do not copy provider material into a client or a screenshot. A generic alert opens the current inbox after authentication. Disable on the device or revoke the relevant session. Local permission controls display while offline. Reconcile the pending retirement before enabling alerts again after account change or reinstall. Simulator injection and local fake acceptance do not establish live delivery. Live delivery is untested.

## Configure one alert provider at a time

Leave `OCW_NATIVE_APNS` and `OCW_NATIVE_FCM` unset when the corresponding provider is unavailable. Each optional value is a JSON reference to the server's secret store. Use `{"provider":"env","key":"OCW_IOS_SIGNER"}` or a `file` reference with a `path` to a mounted secret file. Never put the signing document in either configuration field. This service supports environment and file references. Keep private material out of client builds, notices, reports, logs and backups of configuration.

The referenced value is a single JSON signing document. It must match `environment` set to `production` and `appId` set to `dev.ocw.mobile` in production. For APNs, supply `teamId` and `keyId` (ten uppercase letters or digits each) and the EC P-256 `privateKey`. For FCM, supply `projectId`, the project's matching service account `clientEmail` and its RSA `privateKey` of at least 2048 bits. The separate `dev.ocw.mobile.synthetic` sandbox belongs only to isolated test runs. A missing or invalid signer leaves that provider unavailable. No arbitrary provider URL is accepted. Rotate at the server, restart the affected API workers and check provider availability from the signed-in device before resuming.

The alert says “Open the app to check your inbox.” Recheck the inbox to see current permissions and state. The service rechecks the login, installation revision, consent and current notice before sending. A delivery expires within 15 minutes. A meeting reminder expires by its start time, even if delivery waits for a device. A known temporary failure permits at most two more attempts with backoff starting at 30 seconds. An unknown outcome is never replayed. Let the recovery worker retire stale attempts. Installation registration expires after 30 days without renewal. Reopen the app to check the current registration. Revoke and register again when changing devices or accounts.

## Disable, recover and re-enable

1. **Disable** preparation, reminders and optional alerts first. Revoke affected accounts and sessions. Remove a withdrawn private endpoint review on every replica. Check permission changes before processing further work.
2. **Rollback** application changes only to a version compatible with the additive schema and outstanding queues. Drain or retire pending work through its owning service. Preserve audit, numeric receipts and storage. Do not drop tables, clear queues, replay ambiguous requests or reprocess audio.
3. **Re-enable** only after fresh access and retention review. Verify current migrations, local font digests, job registration and loopback test results. Test one synthetic workflow at a time. Ask the member to choose the account and provide fresh consent wherever required.
