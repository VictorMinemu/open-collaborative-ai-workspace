# Quick 261229-pmc: confirm the permission mode before a Claude Code turn

Claude Code sessions started in plan mode are stopped before they answer. Prove which message reports `default`, reproduce it in a test, then confirm the mode with `setPermissionMode` before the message is sent. `reportAllowed` stays as it is.
