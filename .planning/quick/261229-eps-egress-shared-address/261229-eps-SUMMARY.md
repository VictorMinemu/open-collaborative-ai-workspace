---
status: complete
---

# 261229-eps: services behind the workspace's own CDN can be connected

**Seen**: the sign-in test of a correct MCP server failed when its site and the workspace were behind the same CDN.

**Cause**: the egress guard refuses any host that resolves to an address of the workspace's public URL.

**Changed** (ADR-0179): a public address no longer identifies the workspace's own sites, the name does. Their names, their
bare address, private addresses and the addresses of databases and engines stay refused.

**Checked**: the new cases failed first. The guard's tests, types, Biome and Semgrep. The real guard, configured as the
workspace, reached two real services that share its addresses and still refused the workspace's own name.

**Deploy**: API only. No migration.
