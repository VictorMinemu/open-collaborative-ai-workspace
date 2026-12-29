# The subscription account pool

An organization can keep several Claude and ChatGPT **subscription** accounts in one pool, so work goes on when one
account reaches its usage limit. Admins manage it in **Settings › Account pool** (it needs `provider.manage`). Once an
admin adds accounts, **every Work Zone session and every bot uses them automatically: members do nothing**, and nothing
in the pool asks for an API key. The decisions behind this page are in
[ADR-0044](../adr/0044-subscription-account-pool.md) (the pool),
[ADR-0057](../adr/0057-model-proxy-for-the-account-pool.md) (the Work Zone reaches it through the server's model
proxy) and [ADR-0006](../adr/0006-subscription-sign-in-inside-the-cell.md) (bots signed in inside their runtime).

| Who uses the pool | Claude accounts | ChatGPT accounts |
| --- | --- | --- |
| **Work Zone sessions** (Claude Code, Codex on a device updated to this release) | A setup-token, sealed on the server and used **by the server** for each request (the model proxy, below) | An account signed in **For the Work Zone**, held by the server and used the same way |
| **Work Zone sessions on a device that still runs an older app** | The setup-token, sent only to the device that runs the session | An account signed in **on that device** (one Codex sign-in per account) |
| **Bots** (OpenClaw) | The same setup-tokens, sent to the bots runtime | An account signed in **inside the bots runtime** |

Order of preference, always: the pool's subscription accounts, then the device's own login, then an API key only where
one is already configured (for bots, the organization's Anthropic key stays last). AI chats are not part of the pool:
each member still signs in with their own ChatGPT plan there (ADR-0017).

**Chat names.** A chat with an agent gets its title and icon from the person's own model when they have one, else from a
ChatGPT account signed in **For the Work Zone**, else from the agent itself on the account its bots answer with
([ADR-0156](../adr/0156-chats-that-name-archive-and-recover-by-themselves.md)). Any account that serves the bots is
enough; a ChatGPT account that lives **on a device** cannot name chats. When nothing can, this page says so, chats are
called by their first message, and they get their name a few minutes after you add an account.

## Work Zone through the server (model proxy)

A device updated to this release needs **no Claude Code or Codex sign-in at all**. Install the desktop app (or a
headless runtime), pair it, and its sessions run on the organization's accounts:

- The device's Claude Code and Codex talk to **your server**, at `/api/v1/model-proxy/*` on the workspace's own
  address, instead of to Anthropic and OpenAI. The server holds every account, attaches the session's account to each
  request and forwards it to the provider (`https://api.anthropic.com` and `https://api.openai.com/v1`, fixed; nothing
  else). The CLIs use the providers' documented gateway mode (Claude Code) and custom-provider mode (Codex): their own
  requests, unchanged.
- The device holds only a short-lived **session credential** (12 hours, renewed between turns) that works for that one
  session on that one device. It is not an account credential: no setup-token and no ChatGPT token ever reaches an
  updated device. Stopping the session, revoking the device or removing its access ends it at the next request.
- **Settings › Devices** shows **Org account pool** for each runtime the pool serves on that device, also when the CLI
  is not signed in. The new-session dialog, a bot's Work Zone profile and the desktop app's onboarding say the same.
- A device that still runs an older app keeps working as before (a Claude setup-token sent to the device, ChatGPT
  accounts **On a device**). Where only an update would let the pool serve it, it shows
  **Update Tandem on this device to use the account pool** until it updates: desktop apps update themselves (or from the
  tray), and headless servers update with one click in Settings › Devices › the server › Runtime updates, or by
  themselves at the *Automatic* level.
- When no pool account is ready and **Use the device's own login** is on, the session runs on the device's own login,
  directly with the provider and without the proxy, as before.
- **Fast mode is off for pool sessions.** On a subscription, Claude Code's fast mode spends usage credits (extra money),
  and the organization's accounts must not spend them silently.
- Every generation is recorded once (kind `work_zone`, with the session, the account and the person whose prompt ran),
  token counts only. Prompts, code, answers and headers are never logged, stored or audited.

**Behind your own reverse proxy** (not the bundled Caddy): do not buffer or compress `/api/v1/model-proxy/*`, allow
request bodies of 32 MiB on it, and allow long-lived responses (a turn streams for many minutes). Rule 10 of
[reverse-proxy.md](reverse-proxy.md) has the nginx settings. The bundled Caddy excludes the path from compression, and
the release gate checks it.

## Who manages it and what members see

- **Admins** add, remove, turn on and off, rename, reorder and weight accounts, and pick the strategy. Every change is
  audited (`account_pool.*`) without any token.
- **Members** see an account's **label** only, never a token. Labels are usually the account's e-mail, so pick a label
  you are happy for every member to read.
  - The new-session dialog shows which account a new session will use: **Account: pool (failover)** (or the strategy in
    use), **This device's login**, or **No pool account is ready · resets at 15:40**. There is nothing to choose.
  - A running session shows its account in the header (**Account: ana@acme**, or **This device's login**).
  - When a session moves to another account, its timeline says why: "Switched to account B: A reached its limit until
    15:40".
- A member who opens `/settings/account-pool` reads "Only workspace admins manage the account pool."

## Add a Claude account

Claude accounts on a Pro, Max or Team plan work through a long-lived **setup-token**, made by Anthropic's own sign-in.
You can make it from Settings, with no terminal:

1. In **Settings › Account pool › Claude**, press **Add Claude account** and type a **Label**.
2. Press **Connect a Claude account**. Anthropic's sign-in page opens in a new tab. Sign in with the Claude account you
   want to add and approve.
3. Anthropic's page then shows a code. Copy all of it (it has a `#` in the middle) and paste it in **Paste the code**.
   Press **Add account**.

The server does what `claude setup-token` does: it trades the code for the same one-year token, with the same
inference-only access. The code works once, for 10 minutes. If Anthropic does not accept it, the dialog says "Anthropic
didn't accept this code. It may have expired or been used already. Start again."

**Paste a setup-token instead** is the other way, from any computer where you can sign in to that Claude account:

```bash
claude setup-token
```

Sign in in the browser it opens. The command prints a token that starts with `sk-ant-oat01-`; it is not saved anywhere
on that computer. Paste it in **Setup-token** and Save.

Either way, the token lasts one year. It is sealed in the secret store at once and **never shown again**, to anyone.
Sessions and bots use it right away. An API key (`sk-ant-api…`) is refused here with "This is an API key. Add it in
Settings › Models.": API keys stay on the Models page.

When a token expires or is revoked, its row reads **Paste a new token**: use **Replace the token** on that row and
either connect the account again or paste a new setup-token. Nothing else changes (label, order, history).

**Used by** (Claude section only): **Work Zone and bots** (the default), **Work Zone only** or **Bots only**.

## Add a ChatGPT account

ChatGPT tokens rotate, so each ChatGPT account has exactly one holder that refreshes it: the server (**For the Work
Zone**), the bots runtime (**For bots**) or one device (**On a device**). Press **Add ChatGPT account**; the dialog
asks "Where will this account be used?".

### For the Work Zone

The account serves Codex on **every** device updated to this release, through the server ("Codex on every device,
through the server. Also names chats. No sign-in on devices."). It uses the same Sign in with ChatGPT that members use for AI chats:

1. Choose **For the Work Zone**, type a **Label** and press **Continue with ChatGPT**. ChatGPT's sign-in opens in a new
   tab (the desktop app opens your browser and may finish by itself).
2. Sign in to the ChatGPT account you want to add and approve. The tab then lands on a page that cannot be reached at
   `http://127.0.0.1:1455/…`. That is expected: copy the **full address** from its address bar.
3. Paste it in **Paste the address from that tab** and press **Connect**. The row reads "Sealed on the server", Ready.

The server keeps the account's tokens sealed and is the only one that refreshes them; it also keeps an idle account
signed in. If the sign-in stops working, the row reads **Needs sign-in** and the admin alert offers **Reconnect**, which
runs the same three steps for that same account. A ChatGPT account that does not allow plan usage for apps is refused
with "This ChatGPT account doesn't allow plan usage for apps. Use another account."

### For bots

Choose **For bots**, type a label and press **Start sign-in**. The bots runtime asks OpenAI for a code; the dialog shows
the link and the code (with Copy buttons and an "Expires in m:ss" countdown). Open the link, sign in to the ChatGPT
account, enter the code. The dialog says **Connected** and the row reads **Bots runtime**, Ready. The bots runtime must
be online (Settings › Bots runtime).

The ChatGPT account your organization already signed in for bots on **Settings › Models** (before this release) is
already in the pool as its first account. You do not have to sign it in again.

### On a device (Work Zone)

**On a device** slots still work, on every device, old or new. They are the way to serve Codex on a device that still
runs an older app; on an updated device, **For the Work Zone** needs no sign-in there at all.

A ChatGPT account for Codex sessions lives on one **device** and serves Work Zone sessions on that device only. It can
be a **server device** (a headless runtime, [SERVER.md](../SERVER.md)) or a computer running the desktop app. Two ways:

- **From Settings:** choose **On a device**, pick an online device, type a label, **Start sign-in**. The device asks
  Codex for a code; sign in as above. The account is on, and its row reads **On *device name***. This works on any
  server device, and on a computer that is yours or whose owner shared it with you (Settings › Devices). A computer
  that is not shared with you reads **Not shared with you**: picking it shows the exact command to run there (below),
  with a Copy button, instead of **Start sign-in**.
- **On the device itself**, as the user the runtime runs as:

  ```bash
  ocw-runtime account add codex --label "ana@acme"
  ```

  It prints the link and the code, waits for the sign-in, then says "Signed in (plan: plus). The server lists it under
  Settings › Account pool; an admin turns it on." An account added this way **arrives off**: it serves nothing until an
  admin turns it on. `ocw-runtime account list` lists the accounts on the device; `ocw-runtime account remove codex
  <id or label>` signs one out and removes it (and the server removes its row).

A device keeps up to 10 accounts. Each one has its own Codex home under `~/.ocw/accounts/codex/`, and they share one
session history, so a conversation can continue under another account. The device needs a recent Codex: an old one
ends the sign-in with "Update Codex on this device and try again."

## Pick a strategy

Each section (Claude, ChatGPT) has its own **Distribution**:

| Strategy (as Settings shows it) | What it does | Pick it when |
| --- | --- | --- |
| **Use one until its limit, then the next** (the default; *failover*) | The first ready account in your order. The next one only while it cools down. | You want the simplest, most predictable use: accounts are spent in the order you set (drag them with the arrows). |
| **Round-robin** | The ready account used least recently. | Accounts are equal and you want their usage spread out. |
| **Weighted** | Ready accounts in proportion to their weight (1–100). | Accounts are of different sizes (say, one Max and two Pro: weights 5, 1, 1). |

- **A session keeps its account until that account hits its limit.** The strategy chooses an account when a session
  starts, or when it must change, never per request: every switch loses the prompt cache, and per-request rotation is
  the pattern providers' anti-abuse checks look for.
- **Bots:** OpenClaw picks the account per bot conversation. Failover follows your order. Round-robin and weighted both
  give bots round-robin; Settings says "Bots don't support weighted. They use round-robin."
- **Use the device's own login when no account is ready** (on by default): when every account is off or cooling,
  sessions run on the device's own Claude or Codex login, as before the pool. Turn it off to refuse new sessions
  instead ("No account in the pool is ready. The earliest resets at …").

## What happens at a limit

1. The limit is detected, with the time it resets when the provider gives one. Never a token. For sessions through the
   model proxy the server reads it from the provider's answer itself (Anthropic's rejected unified rate limit, OpenAI's
   plan usage limit). On older devices the runtime reports it (Claude Code's rate-limit event or "You've hit your …
   limit"; Codex's usage-limit error).
2. The account **cools down** until that reset (5 minutes when no time is given, at most 7 days). Its row reads
   **Cooling until 15:40** (or **Tue 15:40**).
3. **The same turn runs again** on the next ready account, in the same session. Through the model proxy, a limit that
   arrives before any answer reached the CLI is invisible to it: the server sends the same request to the next account.
   A limit in the middle of an answer fails that request, and the CLI's next request goes to the next account. On older
   devices Claude Code resumes the same session and Codex resumes the same thread under the next account. Either way
   the member sees the switch line in the timeline and the new label in the header; the prompt is not lost.
4. At most **3 switches per turn**. After that, or when no account is ready, the turn fails with "Every pool account
   reached its limit for this turn. The earliest resets at …", unless the device's own login can take it (the
   fallback above).
5. An account whose sign-in stopped working reads **Paste a new token** (Claude) or **Needs sign-in** (ChatGPT) and is
   skipped until an admin fixes it.

Bots handle limits inside the bots runtime: OpenClaw cools the limited account and moves to the next in the order.

Usage bars appear on a row when the runtime reported usage (Codex reports it; Claude only when it sends its rate-limit
event). The server never polls any usage endpoint. Accounts **For the Work Zone** have no plan usage bars: ChatGPT
sends no usage windows on that route, so their usage comes from the server's own records of each generation.

## Where each credential lives

| Account | Where it lives | Who can read it | What the server keeps |
| --- | --- | --- | --- |
| **Claude setup-token** ("Sealed on the server") | The secret store, sealed per account | Nobody in the browser. The API opens it for each model proxy request of an updated device, and **never sends it to that device**. For a device that still runs an older app it is sent to the device running the session (in memory there, as `CLAUDE_CODE_OAUTH_TOKEN` for that session). The bots runtime gets it as before | The sealed token, label, order, status, last use, usage |
| **ChatGPT for the Work Zone** ("Sealed on the server") | The secret store, sealed for the organization per account | The API alone, for each model proxy request and to refresh it. **Never sent to any device** | The sealed tokens, label, plan, status, last use, usage records |
| **ChatGPT on a device** ("On *device name*") | The device, in that account's Codex home (`auth.json`, written and refreshed by Codex) | Codex on that device. The runtime never reads the file | Label, plan, status, usage. No token, no e-mail, no path |
| **ChatGPT for bots** ("Bots runtime") | The bots runtime's OpenClaw store, one profile per account | OpenClaw in the bots runtime | Label, status. No token |
| **Model proxy session credential** (updated devices) | The device's memory only, for one session, 12 hours, renewed between turns | Claude Code or Codex for that session. Shell commands, hooks and tools started inside the session do not get it in their own environment, but code a session runs can still read it from the CLI's process (below) | Nothing: it is signed when sent and checked on every request |

- A setup-token is never written to disk on a device, never logged and never in an event, an audit row or an error;
  the runtime's redaction also removes the token shape from anything it sends.
- A project cannot redirect a pool session: the runtime pins Claude Code's API address (the server's model proxy, or
  Anthropic on older devices), proxy and certificates for pool sessions, and starts Codex with its own provider
  settings without touching the user's `config.toml`. A project whose `.claude/settings.json` sets `apiKeyHelper`
  chooses its own credentials, so it gets no pool account (its sessions use the device's own login).
- Code a session runs (a repository's tests or scripts, or a prompt injection that gets a command run) runs as the
  device user and can read the session credential from the CLI's process. With it, someone can use the pool for that
  session, from anywhere, until the session stops, the device is revoked or 12 hours pass. Each request is rate limited
  and recorded as usage on that session, so the spend shows in Settings. Stop the session or revoke the device to cut
  it off at once. Only open untrusted repositories in a session if your organization accepts that.

## Remove an account

**Remove** asks for confirmation and says what happens:

- a Claude account: "Its token is deleted from the server.";
- a ChatGPT account on a device: "It is signed out on its device.";
- a ChatGPT account for bots: "It is signed out of the bots runtime." Only that account is signed out; the others stay.

A session that was using a removed or turned-off account moves to the next ready one before its next turn ("Switched to
account B: A is no longer available").

## Known limits

- **Continuing a conversation on another account** is built for both runtimes but still waits for the owner's check
  with real accounts. If it fails, the session says "This conversation could not continue on the next account. Start a
  new session." and the turn fails: a conversation never silently restarts from scratch.
- A project whose `.claude/settings.json` sets `apiKeyHelper` gets no pool token (above).
- Bots treat **Weighted** as round-robin.
- On a device that still runs an older app and has no Claude login of its own (pool accounts only), sessions start on
  the default model, and the automatic session title is not generated yet. Updated devices get their model list
  through the model proxy.
- Two checks wait for the owner with real accounts: Anthropic accepting a setup-token through the model proxy (A1) and
  a Codex turn on a ChatGPT plan account through it (A3). If A1 fails, Claude falls back to the older path (the token
  sent to the device); if A3 fails, the Codex turn shows ChatGPT's error.
- A turn that runs longer than its session credential's remaining time can fail mid-turn (the credential lasts
  12 hours and is renewed between turns, so this is rare).
- Fast mode is off for pool sessions (above).
- A device whose Claude Code is older than 2.1.331, or whose Codex is older than 0.172.0, keeps the older path (the
  setup-token sent to the device, Codex accounts signed in on it) until that CLI is updated and the device reconnects.
- A switch is a full prompt-cache miss: the turn after a switch costs more and is slower.
- Not in the pool: AI chats (each member's own plan), API keys (they stay on **Settings › Models** as metered models),
  and bots through the model proxy (bots still use their own accounts in the bots runtime).

## The providers' terms

Read them before adding accounts. Settings › Account pool shows this sentence next to the Claude pool:

> Anthropic's terms don't allow Claude subscriptions to be shared through a server like this one, so Anthropic may
> suspend these accounts without notice; your organization accepts that risk.

The model proxy is exactly what those terms describe: the server holds the setup-tokens and sends several members'
requests with them. The owner decided to build it anyway and to state the risk plainly
([ADR-0057](../adr/0057-model-proxy-for-the-account-pool.md), decision D-14). Nothing is blocked and nothing asks for a
confirmation. Quoted from ADR-0044 and ADR-0057:

- Anthropic (code.claude.com/docs/en/legal-and-compliance): "Anthropic does not permit third-party developers to offer
  Claude.ai login into their own applications, or to route requests through Free, Pro, Max, or Ultra plan credentials
  on behalf of their users." and "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual
  usage of Claude Code and the Agent SDK." Developers "may not collect, store, or intermediate Claude.ai credentials or
  session tokens", and Anthropic may enforce these rules "without prior notice".
- Anthropic consumer terms: "You may not share your Account login information … or Account credentials with anyone
  else."
- OpenAI Terms of Use: "You may not share your account credentials or make your account available to anyone else" and
  "circumvent any rate limits or restrictions".
- OpenAI Services Agreement: "Customer will not share Account access credentials or individual login credentials
  between multiple users" and "(i) violate or circumvent Usage Limits".

- OpenAI, Sign in with ChatGPT: a server may hold the tokens of its signed-in user, and running Codex on such a token is
  documented. Those pages say nothing about one account serving several people; the general terms above still apply.

**The organization owns the accounts and the risk.** Tandem does not provide accounts, does not pool across
organizations, sends only the official CLIs' own requests (Claude Code, the Agent SDK, Codex) or OpenClaw's, and never
rotates per request. It does not claim this use is permitted by those terms: Anthropic (and possibly OpenAI) may
suspend pool accounts without notice.
