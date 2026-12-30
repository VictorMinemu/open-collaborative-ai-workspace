---
status: complete
---

# 261229-csr: company services ready in personal agents

- **Seen:** agents said they had no tools for a service the company had installed. The connect card did not say where a
  service came from, and asked admins and leads who it was for.
- **Cause:** private defaults came only from accounts connected through that agent. `ocw_connect` answered "already
  connected" and turned nothing on. The admin dialog always saved the service as closed to personal agents.
- **Fix:** [ADR-0182](../../../docs/adr/0182-company-services-ready-and-a-clear-connect-card.md). No migration.
- **Not changed:** team bots, unattended work, colleague requests, deliveries that bring outside content, public
  inventories, stored permissions, existing servers and the API's default.
- **Follow-up for another owner:** `about-ocw/SKILL.md` still sends people to Settings to connect a service.
