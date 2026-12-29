---
status: complete
branch: fix/whatsapp-own-connect
---

# 261229-wac: "connect my WhatsApp" is the built-in link

- **Seen:** the agent answered with a choice card of unreviewed public-list servers named WhatsApp.
- **Cause:** `ocw_connect` and `ocw_connector_find` did not know the personal WhatsApp of ADR-0145, so its name went to
  the public-list mirror. With the organization's switch off, nothing else in the turn mentioned it either.
- **Fix:** `agent-channel/connect-whatsapp.ts` answers before any search with one sentence: link it with
  `ocw_whatsapp_draft` (`offer_link`), already linked, turned off (and who turns it on), or only in the person's private
  chat. No card, request or install. A usable WhatsApp server the company registered itself keeps the ordinary flow.
- **Checks:** the new cases failed first with the choice card. `connect-find`, `connector-find`, `connect-work`,
  `personal-whatsapp`, `connect-copy` and `plugin-contract` pass, and the API typecheck is clean.
- **Not covered:** linking a real phone. It needs the `messaging` profile and its image on the server.
