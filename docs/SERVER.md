# Host a Work Zone server

This guide is for an admin who wants a Linux or macOS machine to run Work Zone sessions for the team, without the
desktop app. You install the Local Runtime (`ocw-runtime`) from your own workspace, pair it from the terminal, run it
as a service, and share it with members and teams in the web. Members then pick the server in **New session** like
any other device. Decisions behind this guide: [ADR-0033](adr/0033-headless-work-zone-server.md).

The workspace itself is installed with [INSTALL.md](INSTALL.md). This guide is about the machines that run sessions.

## Requirements

| What | Notes |
| --- | --- |
| OS | Linux (systemd for the service) or macOS. Windows: not yet |
| Node.js | 24 or later, with npm. `install.sh` refuses an older Node |
| git | The sessions work on git repositories |
| curl or wget | To download the installer and the runtime |
| A user account | A normal, non-root account that owns the runtime, the repositories and the Claude Code / Codex sign-ins |
| Protected signer | A qualified signing service for this account and supervisor. [Check availability](#pairing) before installing. |
| Network | Outbound HTTPS to your workspace, and to the npm registry the machine already uses (or a mirror) |
| Browser (optional) | Linux x64 or arm64, or macOS; about 126 MB downloaded on first use ([Browser](#browser-for-work-zone-sessions)) |

Use a dedicated account (for example `ocw`) on a shared machine. The runtime never needs root: `install.sh` warns when
run as root, and no `ocw-runtime service` command runs as root.

## Prepare a Linux host

The server installer prepares the host by default on Ubuntu and Debian. For an existing or separate
runtime host, download the release's server installer from [Tandem releases](https://github.com/VictorMinemu/open-collaborative-ai-workspace/releases/latest).
From a trusted administrator-owned directory, run the following with your existing runtime account name.

```bash
sudo bash install.sh --prepare-runtime-only --runtime-user ocw
```

This step installs missing `bubblewrap`, `socat`, `ripgrep`, `libreoffice-writer` and `unzip` packages.
It does not install Docker, change your workspace, create a user, or restart sessions. It tests a sandbox
as that account. On Ubuntu, if that fails and AppArmor restricts unprivileged user namespaces, the installer
can load Ubuntu's packaged `bwrap-userns-restrict` profile and install it for subsequent boots. It leaves
existing or disabled profiles and the global kernel setting alone. A second failed probe stops preparation.
If the host is a container, its parent may restrict namespaces. Use a supported host or have its administrator
review the policy. Once the check succeeds, restart any affected Claude Code session.

## Install

In the web: **Settings › Devices › Add a device › Server**. It shows the command for your workspace. On the server, as
the account that will run it:

```bash
curl -fsSL https://ocw.example.com/api/v1/runtime/install.sh | sh
```

The script:

- downloads the runtime from your workspace (`/api/v1/runtime/bundle`) and checks its SHA-256 before using it;
- installs the Claude Agent SDK, its peers and their whole dependency tree beside it from npm with `npm ci
  --omit=optional --ignore-scripts`, from a lockfile embedded in the script: every package at the exact version the
  runtime was built and tested with, each download checked against its integrity hash. The workspace never serves the
  SDK: it is your own npm download;
- writes only to `~/.ocw/runtime/versions/<sha>/`, the `~/.ocw/runtime/current` link, `~/.ocw/runtime/install.json`
  and the launcher `~/.local/bin/ocw-runtime`;
- never uses sudo and never changes system files. It warns when run as root.
- checks Linux tools and the Claude Code sandbox as the runtime account. Codex has a separate
  [sandbox check](#codex-sandbox-on-linux) when the runtime discovers it.

If `~/.local/bin` is not on your PATH, the script prints the line to add to `~/.profile`.

Options, as environment variables before `sh`:

- `OCW_HOME=/srv/ocw`: install somewhere other than `~/.ocw`. The launcher keeps it, so every `ocw-runtime` command
  and the service then use it (an `OCW_HOME` exported later still wins). Where this guide (and the doctor's fix
  lines) say `~/.ocw/…`, read `$OCW_HOME/…`.
- `OCW_SERVER_URL=<url>`: download from another address for the same workspace (for example inside a container).
- `OCW_INSTALL_ALLOW_HTTP=1`: allow plain `http://` to a host other than this machine. Only on a network you trust.

**Upgrade** with one click in Settings › Devices once the server runs v0.3.1 or later (see [Updates](#updates)), or
by running the same command again. The command installs the version your workspace serves now and keeps the
previous one. It never restarts a running service: when no session runs, run `ocw-runtime service restart` (a system
unit: `sudo systemctl restart ocw-runtime.service`).

## Set up

```bash
ocw-runtime setup
```

`setup` does everything in order and can be run again at any time:

1. **Server.** `--server <url>`, else the one the installer used.
2. **Pairing.** It prints a link and a code, and waits (see below). Skipped when the machine is already paired.
3. **Repositories.** `--project <dir>`, repeatable. Clone them first with your own git credentials. Then the
   **projects folder** (`--projects-root <dir>`, see [Projects folder](#projects-folder-project-creation-from-the-web)).
4. **Service.** `--service user|system|none` (see [Run it as a service](#run-it-as-a-service)).
5. **Doctor.** It prints the checks (see [Troubleshooting](#troubleshooting-with-the-doctor)). A failing check does
   not fail setup.
6. **The link** to the device in Settings › Devices, where you share it.

On a terminal it asks for anything missing. Every question has a flag, so a script can run it:

```bash
ocw-runtime setup --yes --name build-01 --project ~/src/app --project ~/src/api --service user
```

| Flag | Meaning |
| --- | --- |
| `--server <url>` | The workspace's URL. Refused when the machine is already paired with another workspace |
| `--name <name>` | The device name proposed for approval (default: the host name). The approver can change it |
| `--project <dir>` | Register a repository (repeatable; already registered ones are skipped) |
| `--service user\|system\|none` | How to keep it running. `system` needs `--user-name` |
| `--user-name <account>` | The account a system unit runs as |
| `--projects-root <dir>` | The folder members' new projects are created in ([Projects folder](#projects-folder-project-creation-from-the-web)) |
| `--yes` | Do not ask. Without `--service`, installs the user service when a service manager exists, else none. Without `--projects-root`, on a service install, uses `~/ocw-projects` |

Exit codes: `0` done, `1` a step failed, `2` a missing or wrong flag (or a value it cannot ask for without a terminal),
`130` cancelled.

A revoked identity requires a fresh profile and owner approval. `--yes` only supplies local setup
defaults. If setup reports an identity or storage problem, follow [device recovery](#device-upgrades-and-recovery)
before retrying. Use HTTPS for remote workspaces.

Repositories later: `ocw-runtime add-project <dir>`, `ocw-runtime remove-project <dir|name>`, `ocw-runtime projects`.
A folder without git works too: sessions run in it; the Changes view says "No git" and isolated worktrees are off.

## Projects folder (project creation from the web)

Members create projects from the web (**New project**: a name, a team and where). This server makes each one as a
folder inside its **projects folder**, one subfolder per team: `<projects folder>/<team>/<project>` (a `-2`, `-3` …
suffix when the name is taken). Nobody types or browses a path in the web.

```bash
ocw-runtime projects-root ~/ocw-projects   # creates it (0700) when its parent exists, checks it, writes runtime.json
ocw-runtime projects-root                  # "Project creation: set up" or "Project creation is off: …"
ocw-runtime projects-root off              # members can no longer create projects here
```

- **At install:** `ocw-runtime setup --projects-root <dir>`. `setup --yes` on a service install without the flag uses
  `~/ocw-projects`.
- **`OCW_PROJECTS_ROOT=<dir>`** in the runtime's environment (for example in `~/.ocw/service.env`) overrides
  `runtime.json`; `projects-root` says "set by OCW_PROJECTS_ROOT".
- **Refused folders:** your home folder or one containing it, system folders, anything inside `~/.ocw` or `~/Library`,
  a file, a folder the runtime's account cannot write to, or a symlink to any of those. Use a dedicated folder.
- **Per-team cap:** at most 200 folders per team on this server (`projects.maxPerTeam` in `~/.ocw/runtime.json`, 1 to
  10000).
- **The path never leaves the server.** It lives in `~/.ocw/runtime.json` only; the workspace learns just whether
  project creation is set up. The doctor's `project-creation` line says the same, without the path.
- **Members can create projects here** is a per-device switch in Settings › Devices; it needs the projects folder.
- `ocw-runtime add-project <dir>` still registers any existing folder, as before.
- The desktop app needs none of this: it uses `~/OCW Projects` unless you choose another folder in its menu,
  **Runtime › Projects folder…**.

### Copies from a Git URL

A member can also start a project as a copy of a **public** repository on one of the organization's allowed sites
(Settings › Work Zone policy › Allowed sites for Git copies). The server checks the address again, pins git to it and
runs git with no credentials, prompts, hooks or submodules, so this server's own git credentials are never used for a
member's copy. Behind a proxy, `HTTPS_PROXY` (and `NO_PROXY`) in `~/.ocw/service.env` are passed to git, and the proxy
then looks up the site's address.

Copies need a git with the fix for CVE-2026-111760 (a plain clone from a malicious server): **2.50.2, 2.51.3, 2.52.1,
2.53.1, 2.54.1, 2.55.1, 2.56.1, or any 2.57 and later**. The runtime decides on the version string alone, so a distro
build that backports the fix to an older version is still refused. Without such a git this server creates empty
projects only, and the doctor's `git` line says "Git copies are off". Stock Ubuntu 24.04 (2.43), Debian 12 (2.39) and
the git of the Apple developer tools are too old. To get a fixed git:

- **Ubuntu:** the git maintainers' PPA.

  ```bash
  sudo add-apt-repository ppa:git-core/ppa && sudo apt-get update && sudo apt-get install git
  ```

- **Debian:** `bookworm-backports` when it carries 2.50.2 or newer (`apt-cache policy git` shows the candidate;
  install with `sudo apt-get install -t bookworm-backports git`), otherwise build a fixed release from source
  (`https://git-scm.com/downloads` › Source) into `/usr/local`.
- **macOS:** Homebrew git (`brew install git`).

The service runs with the `PATH` it was installed with. When the new git is not first on that `PATH` (`/usr/local/bin`
or Homebrew's `bin` after `/usr/bin`), re-run `ocw-runtime service install` from a shell where `git --version` shows the
new release. Then restart the runtime (`ocw-runtime service restart`) and run `ocw-runtime doctor`: the `git` line reads
"Git copies: available", and the device announces copies to the workspace.

## Pairing

Start `ocw-runtime setup` as the service account, or run `ocw-runtime enroll --server <url>`
for enrollment alone. Check that the URL belongs to your workspace.

The runtime keeps the device key in files owned by the service account
([ADR-0110](adr/0110-account-file-service-key-custody.md)). It chooses this storage itself,
so there is nothing to configure. The key, the key state and the local control record live in
`~/.ocw/device-key/`. The folder has mode 0700 and each file has mode 0600. The runtime refuses
the folder or its files if either is a symlink, has another owner or has a looser mode. It never
repairs them. A process running as the same account, such as a coding session, can read this
key, the same way it could read the v0.6.8 device token. Run the service under a dedicated
account and leave `~/.ocw` out of shared backups. A host provisioned with the protected profile
in [ADR-0100](adr/0100-linux-service-device-provider.md) uses that profile instead.

1. Start pairing on the computer you control. Keep the terminal private. It shows a
   time-limited user code and the machine details. It also prints the key checksum as an
   optional extra check.
2. As the device owner, open **Settings › Devices › Add a device** in the intended workspace.
   Enter the displayed code. Check the organization and machine. Deny unexpected requests.
   The key checksum appears under **Key details (optional)** if you want to compare it.
   You need the **Pair your own devices** permission and access to Work Zone.
3. Approve once. The runtime confirms activation. The server is now a signed (`bound`) device.
   Check `ocw-runtime doctor`, which should report `Paired with a verified protected device key`.
   The device should come online under the expected owner. Verify the last seen time,
   daemon version and runtime versions. Settings › Devices says the server keeps its device
   credential in a file owned by its service account.
   Keep codes, approval links, key material and local paths out of recordings and support tickets.

### Transition mode

During the 0.7 transition, the server keeps admitting devices paired before signed identity
([ADR-0104](adr/0104-temporary-legacy-device-admission.md)). Transition mode is on by default.

- A 0.6.8 desktop or server keeps connecting with its stored device token after the server
  upgrade.
- **A 0.7 runtime that still holds a v0.6.8 token upgrades itself when it starts.** It creates
  its key, binds it with a call authenticated by that token, and becomes a signed (`bound`)
  device ([ADR-0110](adr/0110-account-file-service-key-custody.md)). It keeps the same device
  ID, projects and grants. No owner approval, checksum or command is needed. The server clears
  the token in the same step and audits it as `device.identity_bound` with `via: legacy_token`.
  After the first signed reconnect, the runtime deletes its `device-token` file. If the
  workspace is older or unreachable, the runtime keeps the token and tries again on its next
  start.
- A legacy device can answer individual tool approvals in owner sessions
  ([ADR-0108](adr/0108-legacy-device-approvals.md)). Steering, artifacts and shared launches need a signed device.
- Every legacy connection and pairing is logged and audited (`device.legacy_token_used`,
  `device.enrolled` with `legacy`). A signed device is never admitted by a token.

Once **Settings › Devices** shows every device as upgraded, follow the
[steps to turn off transition mode](self-hosting/upgrade-0.6.8-to-0.7.md#3-update-the-devices).
A device still using a token will get HTTP 401 and need owner approval to upgrade.

### Device upgrades and recovery

**Move an Ubuntu (or macOS) server from its v0.6.8 token to a signed device:**

1. **Update the workspace server** to this release and keep transition mode on (the default).
2. **Update the runtime on the server.** A service with automatic runtime updates does this by
   itself. Otherwise, run the install command from **Settings › Devices › Add a device ›
   Server** again as the service account, then run `ocw-runtime service restart`.
3. **Done.** When it starts, the runtime binds its own key and reconnects as a signed device.
   To check, run `ocw-runtime doctor` (look for `Paired with a verified protected device key`) and
   `ocw-runtime status`. The local control socket now answers, so CLI commands reach the running
   service. In **Settings › Devices**, the server stays the same device and is online. Once
   you share it, teammates start sessions on its team projects without asking you (ADR-0168);
   to approve them yourself, revoke that project's permission under the device.

Nothing has to be re-registered. `ocw-runtime enroll --upgrade` still works for a device whose
token is no longer accepted. In that case, the owner approves the request in Settings › Devices.

On a desktop, choose **Upgrade this device**. Before you switch transition mode off, confirm
that every device shows as signed in Settings › Devices. If you need to roll back, use only a
signed-capable build. A pre-0.7 runtime cannot use a bound device.

| What happened | Owner or operator action |
| --- | --- |
| Activation succeeded but its reply was lost | Resume the original operation on the same computer with the same key. Keep the pending state. Verify the existing ID after reconnecting. |
| The current key is available and needs rotation | Run `ocw-runtime enroll --rotate-key`. The old and new keys both participate. Let the runtime confirm the new generation before retiring the previous key. Repeat the same operation if the reply is interrupted. |
| The bound key was lost (on a server, `~/.ocw/device-key/key-*.pem` is gone) | Run `ocw-runtime enroll --replace-lost-key` or choose **Replace a lost key**. The owner must approve a fresh request for that device. Check the previous and new checksums and the generation change. Approval disconnects the old key. |
| The store is locked or unavailable (on a server, `~/.ocw/device-key` has the wrong owner or mode) | Restore the original account's access to its protected store (`chmod 700 ~/.ocw/device-key`, `chmod 600` on its files) and retry. An unavailable store does not establish key loss. Do not create a replacement or remove the profile. |
| The machine is retired or its access must end | In **Settings › Devices**, select **Revoke** on that device and confirm. An authorized owner or administrator needs `device.revoke`. Active work fails, the connection closes and old session links disappear. A revoked registration cannot reconnect. A new enrollment needs a fresh profile and owner approval. |

Revocation ends workspace access. The owners of external credentials remain responsible
for signing out or retiring those credentials with their respective providers. Keep the
registered repositories and any pending local recovery data until their owner confirms
what to preserve.

## Share it with members and teams

Sharing stays in the web, never in the CLI. In **Settings › Devices**, on the server's card:

- **Add people or teams** on the server's card. They start as Supervised; raise the highest mode each may use from
  the list. The server then appears in their New session.
- **Team projects:** link the server's repositories to a team project (Work Zone › the project). Members of the
  project's teams start sessions there.

Sessions run as the server's account, with its files, git credentials and sign-ins. Share only with people who may act
as that account on those repositories.

Members who may use the server can take over its sessions: **Assign to me…** in the session's menu makes the session
theirs, and the running turn finishes first ([ADR-0047](adr/0047-work-zone-session-ownership-and-agent-rename.md)).
Only sessions on a server can be assigned, never a session on someone's own computer. From runtime 0.5.3, which the
server gets through its self-update (see [Updates](#updates)), the session's agent can also rename its session.

## Codex sandbox on Linux

An online device can still refuse to start Codex. The runtime checks that the selected CLI can run a
read-only command in an empty directory. This check runs before a model turn in every permission mode,
including Full access. A working account pool cannot resolve a sandbox failure.

1. Run `ocw-runtime doctor` as the service account. Check the `codex` line separately from the device connection.
2. If the sandbox is unavailable, check that the service account can run the selected Codex executable,
   create private temporary directories and use Linux user namespaces. Review the host's AppArmor or
   container policy. On Debian or Ubuntu, see the administrator preparation steps above. Keep host
   protections enabled. WSL1 cannot run the sandbox.
3. After repair, run `ocw-runtime updates check` on the running service and then `ocw-runtime doctor`.
   The check also follows the configured CLI update policy. Confirm that Settings › Devices lists Codex
   as ready and that New session offers its models.
4. Review the failed session's queue before sending more work. A prompt that never started can still
   be waiting there. A new prompt reopens the session and can dispatch the earlier one first.

## Sign in to Claude Code and Codex on the server

Once the server is paired, the runtime installs both CLIs in its account's home and keeps them up to date
([INSTALL.md](INSTALL.md#keep-claude-code-and-codex-up-to-date-on-devices)). `ocw-runtime updates now claude-code` and
`ocw-runtime updates now codex` do it at once. If the organization turned updates off, install them by hand as the
account that runs the runtime:

- Claude Code with Anthropic's native installer: `curl -fsSL https://claude.ai/install.sh | bash`.
- Codex with OpenAI's standalone installer (see the Codex README).

[INSTALL.md › Keep Claude Code and Codex up to date](INSTALL.md#keep-claude-code-and-codex-up-to-date-on-devices) lists
the other install methods the runtime can update.

If the organization's account pool serves the sessions, that is all. Otherwise sign in as that account. Neither needs a
browser on the server:

- **Claude Code:** `claude auth login`, press `c` to copy the login URL, open it on any computer and paste the code
  back. Or run `claude setup-token` on any computer and put `CLAUDE_CODE_OAUTH_TOKEN=…` in `~/.ocw/service.env`.
- **Codex:** `codex login --device-auth` (turn on device code login in your ChatGPT security settings first). Or, from
  your computer, `ssh -L 1455:localhost:1455 <account>@<server>` and then `codex login` on the server.

For a system unit, run them as its account: `sudo -u <account> -i claude auth login`. The doctor prints these lines
with the right account.

ChatGPT accounts of the organization's [account pool](self-hosting/account-pool.md) signed in on this server stay
signed in even when no session uses them, with runtime 0.5.4 or newer (which the server gets through its
[self-update](#updates)): every few days the runtime asks Codex to renew each idle one, without calling a model
([ADR-0048](adr/0048-subscription-pool-keep-alive-and-bot-reliability.md)). One that can no longer be renewed shows
**Needs sign-in** in Settings › Account pool, and **Reconnect** there signs it in again on this server.

### `~/.ocw/service.env`

An optional file for the runtime's environment, such as `CLAUDE_CODE_OAUTH_TOKEN`, `HTTPS_PROXY` or
`OCW_RUNTIME_UPDATES`:

```bash
install -m 600 /dev/null ~/.ocw/service.env
printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' '<token>' >> ~/.ocw/service.env
ocw-runtime service restart
```

- One `NAME=value` per line, `#` comments, no expansion. A variable already in the environment wins.
- The runtime reads it when it starts, under systemd, launchd or your own supervisor alike. Restart after a change.
- It must be mode 600 and owned by the account. Otherwise the runtime refuses it and logs the `chmod 600` fix.
- The doctor shows which names are set, never the values. Unit files never contain secrets.

## Updates

The runtime keeps Claude Code and Codex up to date by itself and never cuts a running turn (Phase 07.11). The
organization sets the level in Settings › Work Zone policy › Runtime updates; the server can only lower it:
`ocw-runtime updates notify|off|automatic`, or `OCW_RUNTIME_UPDATES` in `~/.ocw/service.env`. Details:
[INSTALL.md](INSTALL.md#keep-claude-code-and-codex-up-to-date-on-devices).

The runtime itself updates from the browser (Phase 07.17.1, [ADR-0040](adr/0040-runtime-self-update.md)). In
**Settings › Devices** › the server's card › **Runtime updates**, the **Tandem runtime** row shows the installed version
and build (`0.3.1 · 1a2b3c4d5e6f`) and the one your workspace serves. When they differ, press **Update**. The device
owner and admins can do it. The organization's level applies here too:

- *Automatic*: the server updates itself when the workspace serves another build, even an older one after a server
  rollback.
- *Notify only*: the row shows "{version} available" and **Update**.
- *Off*: no automatic checks, and **Update** still works.

What an update does:

1. It downloads the runtime and its lockfile from your workspace only (the server URL the device is paired with). It
   checks both SHA-256 hashes against the manifest.
2. It installs the new version beside the running one, under `~/.ocw/runtime/versions/`, with the same fixed `npm ci`
   as the install command.
3. It waits until no session has a turn running on the server. Running turns are never cut. New prompts wait and say
   "Restarting the Tandem runtime on this device… your turn starts when it is back". If turns are still running after 30
   minutes, it gives up without changing anything: the waiting prompts run ("The Tandem runtime update did not run; your
   turn continues") and the run reads as failed. Press **Update** again when they finish.
4. It switches `~/.ocw/runtime/current` and exits, so systemd or launchd restarts it on the new version. Prompts that
   were waiting run after the restart.

The previous version stays on disk. History in the row shows each run (from → to builds, who started it), and the
audit log records the request, the start and the result, never a path. A failure before the switch leaves the running
version untouched.

One click needs a real service (`ocw-runtime service install`, or `setup --service`). A runtime started by hand says
"Run as a service to update from the browser; or re-run the install command". If `systemctl --user cat ocw-runtime`
does not show `OCW_RUNTIME_HOST=service`, run `ocw-runtime service install` once.

**A service installed by a v0.2.x runtime.** Installers before v0.3.0 wrote the unit (or LaunchAgent) without
`OCW_RUNTIME_HOST=service`, and re-running the install command switches the runtime but never rewrites the unit. A
runtime up to v0.4.0 on such a unit says "Run as a service…" although `service status` shows it running. Run
`ocw-runtime service install` (`--system` for a system unit, then the root lines it prints) once on the device: it
rewrites the unit and restarts the runtime when no session runs, and **Update** appears. Newer runtimes accept the old
unit by themselves, only when it still guarantees the restart: systemd runs the process as `ocw-runtime.service`
(its cgroup) or launchd as `org.ocw.runtime`; the unit file is the one `service install` wrote; it runs
`~/.ocw/runtime/current/ocw-runtime.mjs run` and restarts on a failure exit (`Restart=on-failure` or `always`, KeepAlive
on failure); and no drop-in (`ocw-runtime.service.d/*.conf`) sits beside it. Anything else stays "Run as a service…".
`ocw-runtime doctor` and `service status` still flag the old unit ("written by an older runtime") with the same
one-line fix.

**The first update from v0.3.0 is still the install command.** A v0.3.0 runtime does not have the self-update code.
Re-run the command from [Install](#install), then `ocw-runtime service restart` when no session runs. From then on,
every update is one click (or none, at *Automatic*).

**An http-only workspace** (no TLS, on a network you trust): downloads need `https://` except to this machine. Put
`OCW_INSTALL_ALLOW_HTTP=1` in `~/.ocw/service.env` (see above) and run `ocw-runtime service restart`, as you did for
the install command. Keep https wherever you can.

**A new build that does not come back** (it crash-loops under the service manager): the doctor's `daemon` and
`service` lines name it ("The runtime did not come back after updating to …"), and after three minutes offline the
Runtime row in Settings › Devices says **Did not come back** instead of "Restarting…". Turn automatic updates off (this
pauses the Claude Code and Codex updates too). Check [rollback compatibility](#device-upgrades-and-recovery)
before touching `current`. Continue only if the previous build supports the activated device identity,
generation and signing service. Otherwise keep the service offline.

```bash
ocw-runtime updates off                                      # nothing installs it again while you look
ls ~/.ocw/runtime/versions/                                  # the previous build's directory
ln -sfn versions/<previous> ~/.ocw/runtime/current && ocw-runtime service restart
```

The previous build reports the run as failed ("came back on the previous version") and remembers the build that
failed in `~/.ocw/runtime/self-update-failed.json`. *Automatic* never installs that build again; it updates by itself
again as soon as your workspace serves another one. **Update** in Settings may still retry it. Re-running the install
command installs what your workspace serves, so it helps only once the workspace serves a fixed build. When it does,
`ocw-runtime updates automatic` turns the level back on. Under a custom `OCW_HOME`, use that directory in place of
`~/.ocw`.

The doctor still warns when the installed runtime differs from the one your workspace serves.

## Run it as a service

```bash
ocw-runtime service install     # or: setup --service user
ocw-runtime service status
ocw-runtime service logs [-n 200] [--follow]
ocw-runtime service restart
ocw-runtime service uninstall
```

`restart` refuses while a turn, or a program in a terminal, is running. Sessions that are open but idle come back by
themselves. `uninstall` refuses while any session is open.

The service runs `ocw-runtime run` with the absolute paths of node and the runtime, restarts it on failure, writes no
secret in the unit and opens no network port.

**Linux, user unit (default).** `~/.config/systemd/user/ocw-runtime.service`, logs in the journal. Run the install
from a real login of the account (SSH, or `machinectl shell <account>@`), not through `sudo -u`, which has no user
service manager. A server must run without anyone logged in, so turn on lingering once, as an admin:

```bash
sudo loginctl enable-linger <account>
```

`service install` prints this line when lingering is off.

**Linux, system unit for a named account.** `/etc/systemd/system/ocw-runtime.service`, running as `<account>` (never
root). Root never runs `ocw-runtime`: its launcher, runtime and `install.json` belong to the account, and the account's
sessions can change them. So the account prints the unit, and root only writes that text and runs `systemctl`:

```bash
# 1. As the account: pair, register repositories, print the unit and the root lines
sudo -u <account> -i ocw-runtime setup --service system --user-name <account>
#    (later, to print them again: sudo -u <account> -i ocw-runtime service install --system)
# 2. As root: check that the printed unit says User=<account>, then paste the printed lines, which look like
sudo install -m 0644 /dev/stdin /etc/systemd/system/ocw-runtime.service <<'OCW_UNIT'
# Generated by ocw-runtime service install; re-run it instead of editing.
[Unit]
…
User=<account>
ExecStart="/usr/bin/node" "/home/<account>/.ocw/runtime/current/ocw-runtime.mjs" run
…
OCW_UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now ocw-runtime.service
```

The unit runs the account's files as the account (`User=`), never as root. A changed unit prints
`systemctl restart` instead of `enable --now`; run it when no session runs. A non-default `OCW_HOME` goes into the
unit. `ocw-runtime service status` and `logs` find the system unit by themselves. Anything else on it is root's, with
system binaries only:

```bash
sudo systemctl restart ocw-runtime.service
sudo journalctl -u ocw-runtime.service -n 200
sudo systemctl disable --now ocw-runtime.service && sudo rm /etc/systemd/system/ocw-runtime.service && sudo systemctl daemon-reload
```

`ocw-runtime service restart` and `uninstall` print these lines for a system unit, and every `ocw-runtime service`
command run as root stops and says so.

**macOS.** A LaunchAgent, `~/Library/LaunchAgents/org.ocw.runtime.plist`, logs in `~/.ocw/logs/runtime.log` (moved to
`runtime.log.1` above 5 MB). A LaunchAgent runs only while the account is logged in. On a Mac server, turn on
automatic login for that account (System Settings › Users & Groups), so the runtime comes back after a reboot.

**No systemd (containers, WSL without systemd).** `service install` refuses. Run `ocw-runtime run` under your own
supervisor: a Docker restart policy, tmux, supervisord.

### One runtime per account

Each account's `~/.ocw` has one runtime: the desktop app or the service, never both. `service install` refuses while
the desktop app (or a hand-started `ocw-runtime run`) runs on the account. Quit it first, or use another account.

## Isolated server (Phase 07.16)

Bots can run Work Zone sessions on this server (ADR-0038, [DEMO.md](DEMO.md#bot-work-zone-orchestration-phase-0716)).
After a bot reads outside content (MCP results, attachments, webhooks, mail, web pages), text written by others can
steer what it asks the coding agent to do. Such a session runs in Full access **only on an isolated server**. Turn the
mark on only on a machine that holds nothing else that matters: no other projects, no personal credentials, no access
to internal systems the bot should not reach.

```bash
ocw-runtime full-access on          # the device's own Full access opt-in (ADR-0012), needed for any Full access
ocw-runtime isolated-server on      # prints the warning, then sets the mark
ocw-runtime isolated-server status  # {"isolatedServer": true, "host": "service", "honoured": true, ...}
ocw-runtime isolated-server off
```

- **Set only here.** The mark lives in `~/.ocw/runtime.json` and reaches the API only in the device's own frames. The
  web and the API can never set it; Settings › Devices shows it read-only ("Set on the device").
- **`OCW_ISOLATED_SERVER`** (`1`/`true` or `0`/`false`) in the daemon's environment, for example in
  `~/.ocw/service.env`, overrides `runtime.json`. `status` shows the source.
- **Only for service installs.** The API honours the mark only when the daemon reports itself as a headless service:
  `OCW_RUNTIME_HOST=service`, which the systemd unit and the LaunchAgent set, or the bundle `install.sh` installed. The
  desktop app sets `OCW_RUNTIME_HOST=desktop`, so a laptop is never isolated; there `status` says `"honoured": false`
  with a note.
- **It allows nothing alone.** A bot still needs the organization policy, the device's Full access opt-in, the
  sponsor's Full access on this device, "Allow Full access for this bot" and a profile whose highest mode is Full
  access. Without the mark, a session that once followed outside content never runs in Full access here again.

## Private folder snapshots

A server used for ordinary projects needs a separate qualification to receive a folder snapshot.
Run `ocw-runtime doctor` as the service account and follow the
[service prerequisites](workzone/local-folders.md#service-prerequisites). Check the installed helper
and adapter, model eligibility, private volume, delegated process group and isolation result. The source
desktop and server must each pass their checks. Leave new transfers disabled on a host that cannot
demonstrate them. A grant for the bot to read local files does not permit a server transfer.

Keep the same service identity available for outstanding transfers. After a disconnect, reconnect
and check the original generation, the confirmed Stop and the return or discard receipt before
retiring that service. A prompt interruption alone leaves the session available. If the server
cannot verify cleanup, follow [recovery](workzone/local-folders.md#recover-without-losing-work)
and keep the local review and recovery copies intact.

## Browser for Work Zone sessions

Claude Code and Codex sessions on this server can drive a browser that runs **on this server** (Phase 07.13,
[ADR-0035](adr/0035-work-zone-local-browser.md)), so an agent can open the app it is building on the server's own
`localhost` (or anything this server reaches), read the page, click and type, wait and take screenshots. The page is
the pinned Chrome for Testing headless shell, one page per session, in a throwaway profile deleted when the page
closes. People who can see the session watch it live in its Browser tab, and the person who asked can take control to
sign in to a site. That sign-in is saved for them only.

**Three switches, all off by default.** A session gets the browser only when all three say yes, decided by the server
for each turn and checked again here before every call:

1. **The organization:** an admin turns on **Allow the browser in Work Zone sessions** in Settings › Work Zone policy.
2. **This server:** the device's owner runs `ocw-runtime browser on` here (the server can never turn it on).
3. **This runtime's version:** 0.5.0 or later. An older runtime shows "Update this device to use the browser" in the
   session ([Updates](#updates)).

```bash
ocw-runtime browser on                    # this server's opt-in, in ~/.ocw/runtime.json (the running runtime reloads it)
ocw-runtime browser off                   # off again: every open page closes
ocw-runtime browser status                # Browser: on (config) · installed 156.0.8078.47
ocw-runtime browser install               # fetch the pinned build now instead of on first use
ocw-runtime browser install --from-zip <zip>   # install from a zip you copied here (offline hosts); same checksum check
```

- **First use downloads it.** The runtime fetches the pinned build for its platform from Google's Chrome for Testing
  storage (about 126 MB on Linux), checks its SHA-256 against the value pinned in the runtime, and installs it under
  `~/.ocw/browsers/<version>/`. `OCW_BROWSERS_DIR` moves that folder (a location only; the checksum still applies). A
  wrong checksum is a hard refusal. The system's own Chrome is never used.
- **`OCW_ALLOW_BROWSER`** (`1`/`true` or `0`/`false`) in the daemon's environment, for example in
  `~/.ocw/service.env`, overrides `runtime.json`. `status` shows the source.
- **Missing Linux libraries.** A slim server lacks the shared libraries the browser links. The doctor's `browser` line
  names them and prints one line to run as root, for example on Debian bookworm:
  `sudo apt-get install -y libasound2 libatk-bridge2.0-0 libatk1.0-0 … libxrandr2` (Ubuntu 24.04 gets its `t64`
  names). Fonts are not needed to start it; install `fonts-liberation` if pages show empty boxes in screenshots.
- **Ubuntu 23.10 and later** restrict unprivileged user namespaces, which Chromium's sandbox needs. The doctor then
  prints the line that writes an AppArmor profile for this one binary (`/etc/apparmor.d/ocw-chrome-headless-shell`).
  Prefer that over turning the restriction off for the whole machine.
- **The runtime never runs `sudo`** and never installs a system package itself: you run the doctor's line.
- **Approvals.** Opening a host the session has not used yet asks once in the session (it shows `host:port`);
  `localhost`, `127.0.0.1` and `[::1]` never ask. Full access skips these prompts. Cloud metadata addresses
  (`169.254.169.254`, `metadata.google.internal` and the like) are always refused, but only by name and address: on a
  cloud VM, also block the metadata address for the runtime's account in the host firewall, because a public name that
  resolves to it is not refused by name.
- **What reaches the workspace.** The audit and the session timeline carry the action and `scheme://host:port` only,
  never a path, page text or what anyone typed. Frames stream only while someone watches.

**Running the runtime in a container.** Keep Chromium's sandbox on: start the container with the bots' seccomp profile,
which is Docker's default plus what the sandbox needs:

```bash
docker run --security-opt seccomp=infra/sandbox/browser/seccomp.json …   # the file from this repository
```

The headless server proof does exactly this in a clean `node:24.22.1-bookworm-slim` container
(`bash scripts/e2e-isolated.sh --cmd "bash scripts/headless-server-proof.sh"`). Only when the container cannot allow
that, and the container runs nothing but the runtime, set `"browser": { "sandbox": "container" }` in
`~/.ocw/runtime.json` (or `OCW_BROWSER_SANDBOX=container`): the browser then runs without its own sandbox, inside the
container's. It is never automatic, it works only inside a container (outside one the doctor fails it and the browser
does not start), and the doctor reports it as a warning.

**Sign-ins and this machine.** A member's saved sign-in loads only in that member's own turns of a session only they
(and this server's owner) can see, and is closed again at the end of each of their turns. While it is loaded, this
server's owner, and programs running as the runtime's account, can reach the browser. Members are told so; give the
runtime's account to nobody else.

## Terminals on this server

The person who paired this server can open terminals on it from their Work Zone
([ADR-0203](adr/0203-terminals-in-the-work-zone.md)): a login shell of the account the runtime runs as, in a project's
folder or in a session's own copy of it. **Only that person**, and only while nobody else uses this server: once it is
shared, terminals are closed and refused, for its owner too.

**Two switches, both off by default.** An admin turns on **Allow terminals in the Work Zone** in Settings › Work Zone
policy, and the owner runs this here (the workspace can never turn it on):

```bash
ocw-runtime terminal on        # this server's opt-in, in ~/.ocw/runtime.json (the running runtime reloads it)
ocw-runtime terminal off       # off again: every open terminal closes, with what was started in it
ocw-runtime terminal status    # Terminals: on (config)
```

- **`OCW_ALLOW_TERMINAL`** (`1`/`true` or `0`/`false`) in the runtime's environment overrides `runtime.json`.
- **Nothing is kept.** What you type and see passes through the workspace and is never stored there. The last 2,000
  lines of each terminal stay in this server's memory, so that a reload shows them again.
- **They end** when you close them, when either switch goes off, when the runtime stops, and after 12 hours at the
  prompt with nobody looking (72 with a program running). A program that detaches itself on purpose (`tmux`, `setsid`)
  goes on, as in any terminal.
- **Alpine and other musl systems** have no build of the terminal component: terminals say so, the rest works.

## Behind a proxy

The pairing and download routes are rate limited per client IP, per route and per API instance:

| Route | Limit |
| --- | --- |
| Start a pairing | 10 per 10 minutes per IP (an IPv6 /64 counts as one IP); at most 1,000 per 10 minutes per workspace |
| Poll for approval | 60 per minute per IP |
| Look up, approve, deny | 10 per minute per member, shared |
| `install.sh`, bundle, checksum, version | 30 per minute per IP, each |

When the API runs behind a reverse proxy, set `OCW_TRUST_PROXY=1` on the API so it sees each client's IP; otherwise
every server shares the proxy's budget. The bundled Caddy proxy sets it
([reverse-proxy.md](self-hosting/reverse-proxy.md)). With several API instances, each one counts on its own.

The install script takes its server URL from the API's `OCW_PUBLIC_API_URL`, never from the request. To stamp the
runtime's source commit in its manifest, build the images with
`OCW_SOURCE_COMMIT=$(git rev-parse HEAD) docker compose up -d --build --wait`.

## Troubleshooting with the doctor

```bash
ocw-runtime doctor            # or --json
sudo -u <account> -i ocw-runtime doctor    # for a system unit: run it as the service's account
```

Each check reports `ok`, `warn` or `fail` with guidance. A failing check returns exit code 1.
Review diagnostics locally before sharing a summary. The pairing check asks the configured
supervisor to verify the saved identity for this workspace.

| Check | What it means |
| --- | --- |
| `node` | Node 24 or later |
| `runtime` | The installed runtime matches the one your workspace serves |
| `pairing` | The workspace accepts the protected key for this registration and service profile |
| `server` | The workspace answers `/health` |
| `daemon` | The runtime is running and connected |
| `service` | The service is installed and active (and lingering is on, on Linux) |
| `claude-code`, `codex` | Installation, version, account availability and the Codex sandbox on Linux |
| `runtimes` | At least one runtime can start a session |
| `browser` | The Work Zone browser: off (ok), on and not yet downloaded (warn), or on and ready; a fail names the one line that fixes it ([Browser](#browser-for-work-zone-sessions)) |
| `git` | git is installed; whether it can copy repositories from a Git URL ([Copies from a Git URL](#copies-from-a-git-url)) |
| `projects` | Each registered repository exists and is a git repository |
| `project-creation` | A usable projects folder is set up (warn when off, with `ocw-runtime projects-root <dir>`); never prints the path |
| `updates` | The runtime CLI updates level of the running runtime |
| `service-env` | `~/.ocw/service.env`: absent, loaded (names), or refused |

A new server shows `runtimes: fail` until Claude Code or Codex is installed and signed in: that is expected for the
first minutes after `setup`, while the runtime installs them. Run as another account (for example root), the doctor checks that account's files and sign-ins, so run
it as the service's account.

Other common cases:

- **The device stays offline.** `ocw-runtime service status`, then `ocw-runtime service logs`. After a reboot on
  Linux, check lingering; on a Mac, automatic login.
- **Workspace mismatch.** Use the original workspace and service profile. To move to a different
  workspace, revoke the old device and enroll a new identity in a fresh profile.
- **A session cannot start a runtime.** The doctor's `claude-code` and `codex` lines say what is missing.
- **The browser does not start.** The doctor's `browser` line says why, with one fix: the `apt-get install` line for
  missing libraries, the AppArmor profile line on Ubuntu, or `browser.sandbox: container` set outside a container
  (remove it). A session that shows no browser at all is off in the organization's policy, off on this server
  (`ocw-runtime browser status`), or on a runtime older than 0.5.0.
- **"The runtime did not come back after updating to …".** A new build crash-loops: see the way back in
  [Updates](#updates).

## Uninstall

```bash
ocw-runtime service uninstall
rm -rf ~/.ocw/runtime ~/.local/bin/ocw-runtime     # ~/.ocw/runtime holds install.json too
```

Then revoke the device in Settings › Devices. `~/.ocw` also holds the pairing and the registered repositories; remove
it too to start from scratch.

## Not supported yet

- A Windows service.
- Cloning repositories from the CLI (clone them yourself, then `add-project`).
- Sharing or granting access from the CLI (use Settings › Devices).
- A container image of the runtime.

## Download session results

From v0.6.5, ask for the deliverables in the conversation. Claude Code and Codex receive instructions to
copy requested files into `OCW-Results/<prompt-id>/` in the project and quote the exact relative paths in
backticks. Each successfully stored file appears below the answer with a download button. The files are
available to everyone who can read the session. Only send material intended for that audience.

If you see a path without a card, check that both the workspace and the runtime have been updated,
storage is enabled, and the requesting member can upload files. Ask for a new copy in the current turn.
The limit is five files per turn and the organization's per-file limit or the server ceiling, whichever is lower.
