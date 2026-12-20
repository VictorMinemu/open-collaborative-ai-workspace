# Reattach an unused Codex session

Reproduce a service restart with an empty Codex thread and one with actual work. Keep the OCW identity. Only request a runtime resume for Codex if a prompt may have run. Never drop a thread reference on a resume error.
