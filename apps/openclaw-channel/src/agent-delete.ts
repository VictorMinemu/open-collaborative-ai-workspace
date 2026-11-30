import { lstat, readdir, rm, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * D-02 (07.13.1.1.1): a bot that really goes (absent from the cell snapshot) is removed with OpenClaw's own
 * `agents.delete`, never with a raw `rm -rf <stateDir>/agents/<id>` under the running gateway. The gateway keeps an
 * in-process execution owner for each agent database; deleting the file behind its back left every later turn of that
 * bot failing ("Agent creation no longer owns its originally observed target") until a restart (research root cause B).
 * `agents.delete` closes and fences those databases, removes the roster entry itself and, with `deleteFiles`, moves the
 * agent's paths to `os.homedir()/.Trash/.fs-safe-trash-<ts>-*` (`@openclaw/fs-safe` `resolveTrashDir`).
 *
 * The call goes over `callGatewayFromCli` (public `openclaw/plugin-sdk/gateway-runtime`), the loopback client behind
 * `openclaw gateway call` that autostart-guard.ts already uses: inside the gateway it connects with the shared token the
 * cell entrypoint puts in the env; no new port, no token on any command line. `dispatchGatewayMethod` is not usable from
 * the reconcile loop (it only runs inside an authenticated plugin route or RPC handler).
 *
 * The trash sits outside the `openclaw-state` volume but lives until the container is recreated, so a deleted bot's
 * transcripts would linger (research Pitfall 12): after a successful call that trashed something, only the
 * `.fs-safe-trash-*` containers that appeared during that call are removed (lstat: a link is unlinked, never followed).
 * OpenClaw itself refuses to delete the only configured agent and shared-auth owners; a refused or failed call is logged
 * by id and the next reconcile asks again.
 */

/** A plugin-owned OpenClaw agent id (`openClawAgentIdFor`): `ocw-` + lower-case letters, digits, `-`, `_`. */
const OWNED_AGENT_ID = /^ocw-[a-z0-9_-]+$/u;
const TRASH_CONTAINER = /^\.fs-safe-trash-/u;
const DELETE_TIMEOUT_MS = 30_000;

type CallGatewayFromCli = (
  method: string,
  opts: { json?: boolean; timeout?: string },
  params?: unknown,
  extra?: { progress?: boolean },
) => Promise<unknown>;

export type AgentDeleter = {
  /** True when OpenClaw deleted the agent; false (logged, never thrown) when refused, failed or not ours. */
  delete(agentId: string): Promise<boolean>;
};

type DeleteAnswer = { ok?: unknown; removed?: unknown };

export function createAgentDeleter(
  opts: {
    /** Test seam: the `openclaw/plugin-sdk/gateway-runtime` module. */
    load?: () => Promise<{ callGatewayFromCli: CallGatewayFromCli }>;
    /** The gateway process's home (default `os.homedir()`, where OpenClaw's trash lives). */
    homeDir?: string;
    log?: { info?: (m: string) => void; warn?: (m: string) => void };
  } = {},
): AgentDeleter {
  // Literal specifier: OpenClaw's plugin loader only aliases `openclaw/plugin-sdk/*` it can see statically.
  const load =
    opts.load ??
    (async () =>
      (await import("openclaw/plugin-sdk/gateway-runtime")) as unknown as {
        callGatewayFromCli: CallGatewayFromCli;
      });
  const trashDir = () => path.join(opts.homeDir ?? os.homedir(), ".Trash");

  /** Names of the trash containers now; an empty set when there is no trash yet; null when it cannot be read safely. */
  async function trashContainers(): Promise<Set<string> | null> {
    try {
      const dir = await lstat(trashDir());
      if (!dir.isDirectory()) return null;
      return new Set((await readdir(trashDir())).filter((name) => TRASH_CONTAINER.test(name)));
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? new Set() : null;
    }
  }

  async function removeNewContainers(before: ReadonlySet<string>): Promise<void> {
    const after = await trashContainers();
    if (!after) return;
    for (const name of after) {
      if (before.has(name)) continue;
      const target = path.join(trashDir(), name);
      try {
        const st = await lstat(target);
        if (st.isDirectory()) await rm(target, { recursive: true, force: true });
        else await unlink(target);
      } catch (error) {
        opts.log?.warn?.(
          `trash container ${name} not removed (${(error as NodeJS.ErrnoException)?.code ?? "error"})`,
        );
      }
    }
  }

  return {
    async delete(agentId) {
      if (!OWNED_AGENT_ID.test(agentId)) return false;
      const before = await trashContainers();
      let answer: DeleteAnswer | null;
      try {
        answer = (await (
          await load()
        ).callGatewayFromCli(
          "agents.delete",
          { json: true, timeout: String(DELETE_TIMEOUT_MS) },
          { agentId, deleteFiles: true },
          { progress: false },
        )) as DeleteAnswer | null;
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 120);
        opts.log?.warn?.(`OpenClaw agent ${agentId} not deleted (${message}); retried on the next sync`);
        return false;
      }
      if (answer?.ok !== true) {
        opts.log?.warn?.(`OpenClaw agent ${agentId} not deleted (no ok answer); retried on the next sync`);
        return false;
      }
      const trashed =
        Array.isArray(answer.removed) &&
        answer.removed.some((r) => (r as { method?: unknown } | null)?.method === "trash");
      if (trashed && before) await removeNewContainers(before);
      opts.log?.info?.(`deleted OpenClaw agent ${agentId} (agents.delete)`);
      return true;
    },
  };
}
