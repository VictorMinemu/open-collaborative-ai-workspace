# Windows pairing recovery, runtime errors and app update

Meeting 2026-12-28, point 2. Follows 261228-wrh (the runtime starts on Windows).

## Findings

1. A device removed while its app was closed gets HTTP 401 on every key exchange. The daemon retries forever, the app
   says "Connecting to server…" and onboarding offers "Reconnect". A device removed while connected is stored as
   `revoked`, but onboarding then says "Unlock secure storage".
2. A runtime that never starts leaves "Checking…" with no reason and no way to retry.
3. A runtime that keeps failing makes `appDaemonKind()` answer `external_install`, so "Restart to update" is refused.
   v0.7.5 and v0.7.6 on Windows are in that state: they cannot update themselves.
4. New project lists the person's computers without saying which one is this one.

## Tasks

1. Daemon: `status.refused` after three refused proofs over at least 30 s, each after an accepted challenge. The
   server's uniform 401 stays as it is. The flag clears on the next success and never deletes a key.
2. Desktop: "Pair again" for a refused or revoked device, behind the native unpair confirmation.
3. Desktop: a fixed reason and Retry in onboarding when the runtime or its tool check does not finish.
4. Desktop: a runtime waiting between failed starts, proven absent, counts as stopped for "Restart to update".
5. Web: "This computer" in New project and Settings › Devices.

No migration, ADR or API change. Out of scope: the copy-code button (point 3), the update notice redesign (point 17).
