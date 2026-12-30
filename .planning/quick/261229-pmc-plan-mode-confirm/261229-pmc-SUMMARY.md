# Summary

CLI 2.1.358 starts in `default` whatever `--permission-mode` it is launched with, and says so in the `init` that follows the first message. Plan sessions were therefore stopped by the mode check; Accept edits and Auto sessions ran their first turn in `default`.

The first turn of each process in a mode other than `default` now confirms it with `setPermissionMode` before its message is sent. If the CLI refuses, the message is never sent. Checked against the real CLI: new session, resume, wake after retirement and the owner's setup all report `plan`.
