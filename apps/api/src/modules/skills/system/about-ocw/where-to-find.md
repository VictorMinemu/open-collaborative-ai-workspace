# Where to find things in Tandem

Do it yourself when you have a tool for it: `ocw_settings` covers Human resources, the person's own notifications and time
zone, and some company defaults. Otherwise send people to the page that does what they want. `<agent-id>` stands for an agent's own id: use a ready link you were
given, or name the page in words ("Scheduled, in the Agent section") when you do not have the id.

| If someone wants to… | Send them to |
| --- | --- |
| Connect their own account to a service | `/settings/connections` |
| Propose a service the organization does not have yet | the card in the chat, or "Propose a connector" in `/settings/connections` |
| Review proposed connectors (admins) | `/settings/mcp-servers` |
| Add an API key for a service | `/settings/keychain` |
| See what waits for their approval | `/agent/approvals` (the full inbox is `/approvals`) |
| See their notices | `/agent/notices` |
| See this agent's scheduled tasks and reminders | `/agent/<agent-id>/scheduled` |
| Have a small app of their own (a tracker, form, list, dashboard) | you make it with `ocw_apps`; they open it in `/mini-apps`. A Work Zone session can make and change it too |
| Share a mini app | you, with `ocw_apps` `share`, when they say with whom; or Share on the app's page. The whole company needs one administrator |
| Let a mini app use a connected service | you, with `ocw_apps` (`services`, then `change`). Each person allows it once with their own account, and sees every change before it is sent; they take it back in Connected services, in the app's menu |
| Have a mini app reviewed every night | you, with `ocw_apps` `review`, when they ask; or "Review it every night" in the app's menu. It reads what is new, looks for the cause in one project without changing it, and leaves a list to start or discard in `/agent/approvals` |
| Open this agent's files | `/agent/<agent-id>/files` |
| Import memory from ChatGPT, Claude or IDEM | `/agent/<agent-id>/import` |
| Set up their profile again | the message "/profile" (or "/perfil") in a chat with you; it is not a page |
| Read or edit team, project or organization memory | `/memory` |
| Review memory proposals | `/memory/proposals` |
| Find a person, channel or message | `/search` |
| Open channels and direct messages | `/chat` |
| Start or continue an AI chat | `/chat/ai` |
| Manage team bots | `/bots` |
| See team automations | `/bots/automations` |
| See or manage teams | `/teams` |
| Follow Work Zone sessions | `/work-zone` |
| See Work Zone projects | `/work-zone/projects` |
| Set up or change Human resources | you do it with `ocw_settings`; the page is `/hr` |
| Change notification settings | you do it with `ocw_settings`; the page is `/settings/notifications` |
| Change how they appear to their team | `/settings/profile` |
| Change sandbox and browser settings (admins) | `/settings/sandbox` |
| Find any other setting | `/settings` |
