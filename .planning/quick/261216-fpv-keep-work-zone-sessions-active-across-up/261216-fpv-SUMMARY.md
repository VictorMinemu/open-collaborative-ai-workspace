# Keep sessions open across upgrades

The daemon used to send completed events from adapter teardown during a normal shutdown. The new test reproduced a second completed session after one explicit stop. Disconnect the device link before closing the adapters so that the next hello can reattach the remaining sessions. The server still owns queues, history and settlement.

The upgrade command checks for active or dispatched work before the consistent backup and again after image builds. A failed check stops the upgrade. Verified with mocked operator command sequencing and runtime events over the test WebSocket. The previous tag was already pushed, so 0.6.7 includes both changes.
