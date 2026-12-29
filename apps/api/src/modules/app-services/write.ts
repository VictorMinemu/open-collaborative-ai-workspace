import type { AppService, AppServiceInput } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { mayChange } from "../../lib/approval-actions";
import { type AppActor, type AppServicePort, fold, invalid } from "../apps";
import { isReadOnly, offeredTools, type UsableTool, usableTools } from "../work-connectors";
import type { AppServices } from "./index";

/** What whoever writes an app is told about the services it could use, and how the names they write become ids. */

/** One answer to a model, whichever way it asked. */
const ANSWER_CHARS = 24_000;

/** A person at an app acts for themselves: no bot, and nobody asked for them. */
export const alone = (userId: string) => ({
  authorUserId: userId,
  requesterUserId: userId,
  sponsorAgentId: null,
});
/** Only what the catalog marks as reading and is not called otherwise. Anything else is shown to the person first. */
export const changes = (row: UsableTool, readOnly = isReadOnly(row)) => mayChange(row.tool.name, readOnly);

type Service = { id: string; name: string; rows: UsableTool[] };

export function createAppServicePort({ perms, calls }: AppServices): AppServicePort {
  async function servicesOf(tx: Tx, actor: AppActor): Promise<Service[]> {
    const found = new Map<string, Service>();
    for (const row of await usableTools(tx, alone(actor.userId), perms)) {
      const { id, name } = row.server;
      const service = found.get(id) ?? { id, name, rows: [] };
      service.rows.push(row);
      found.set(id, service);
    }
    return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  const listed = (all: Service[]) => all.map((s) => `${s.name} (${s.id})`).join("; ") || "none";
  /** By id or by name. Two with one name are a question, never a guess. */
  function find(all: Service[], said: string): Service | string {
    const wanted = fold(said);
    const matches = all.filter((s) => s.id === said.trim() || fold(s.name) === wanted);
    if (matches.length === 1) return matches[0]!;
    return matches.length
      ? `Several services are called "${said}". Use the id: ${listed(matches)}.`
      : `There is no service "${said}" the person can use. There are: ${listed(all)}.`;
  }

  return {
    async describe(tx, actor, ask) {
      const all = await servicesOf(tx, actor);
      if (!ask.service) {
        const principal = {
          kind: "mini_app" as const,
          organizationId: actor.organizationId,
          userId: actor.userId,
          appId: "",
        };
        const lines: string[] = [];
        for (const { id, name, rows } of all) {
          const { kept } = await calls.candidatesFor(tx, {
            principal,
            server: rows[0]!.server,
            filter: async (_tx, accounts) => accounts,
          });
          lines.push(JSON.stringify({ service: name, id, connected: kept.length > 0, tools: rows.length }));
        }
        return lines.length
          ? [
              "Services an app can use. Each person uses their own account. Ask again with service for its tools.",
              ...lines,
            ].join("\n")
          : "The person has no connected service an app could use. They connect one in Settings › Connections.";
      }
      const service = find(all, ask.service);
      if (typeof service === "string") throw invalid([service]);
      const wanted = ask.tools && new Set(ask.tools);
      const tools = offeredTools(service.rows).filter(({ row }) => !wanted || wanted.has(row.tool.name));
      const lines = [
        `${service.name} (${service.id}). ${wanted ? "" : "Ask again with tools for what they take. "}The person sees and allows each call that changes something.`,
      ];
      let size = lines[0]!.length;
      for (const { row, tool } of tools) {
        const line = JSON.stringify({
          tool: row.tool.name,
          about: wanted ? tool.description : tool.description.slice(0, 160),
          changes: changes(row),
          ...(wanted ? { takes: tool.inputSchema } : {}),
        });
        size += line.length;
        if (size > ANSWER_CHARS) {
          lines.push(`${tools.length - lines.length + 1} more. Ask for them by name with tools.`);
          break;
        }
        lines.push(line);
      }
      return lines.join("\n");
    },

    async resolve(tx, actor, wanted, had) {
      const all = await servicesOf(tx, actor);
      const problems: string[] = [];
      const out: AppService[] = [];
      for (const { key, service: said, tools } of wanted as AppServiceInput[]) {
        const before = had.find((h) => h.serverId === said);
        const found = find(all, said);
        if (typeof found === "string") {
          // Whoever changes the app may not have a service it already used.
          if (before && tools.every((t) => before.tools.includes(t)))
            out.push({ key, serverId: before.serverId, tools });
          else problems.push(`services.${key}: ${found}`);
          continue;
        }
        const names = new Set([...found.rows.map((r) => r.tool.name), ...(before?.tools ?? [])]);
        const missing = tools.filter((t) => !names.has(t));
        if (missing.length)
          problems.push(
            `services.${key}: ${found.name} has no tool ${missing.map((t) => `"${t}"`).join(", ")}. Look with action: services.`,
          );
        else out.push({ key, serverId: found.id, tools });
      }
      if (new Set(out.map((s) => s.serverId)).size !== out.length)
        problems.push("services: list each service once, with all its tools.");
      if (problems.length) throw invalid(problems);
      return out;
    },
  };
}
