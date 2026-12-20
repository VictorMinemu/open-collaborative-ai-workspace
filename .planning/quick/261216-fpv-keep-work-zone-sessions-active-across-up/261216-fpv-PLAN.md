# Preserve Work Zone sessions across upgrades

Separate a runtime process shutdown from an explicit session stop. Wait for active work before the consistent backup and again before replacing services. Verify reconnect behavior, queued work, and explicit stops. Ship a new immutable tag because the previous tag already exists.
