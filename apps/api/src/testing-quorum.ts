import type { QuorumGroup } from "@ocw/contracts";
import { type Fixture, ok, TOOL } from "./testing-tool-approvals";

export const policyPath = "/api/v1/tool-approval-policies";
export async function govern(
  f: Fixture,
  options: { tool?: string; groups?: QuorumGroup[]; amount?: object; seats?: number } = {},
) {
  const tool = options.tool ?? TOOL;
  const selectors = [f.martaId, f.luisId, f.danaId].map((userId) => ({ kind: "user" as const, userId }));
  const groups = options.groups ?? [{ seats: options.seats ?? 2, selectors }];
  if (tool.includes("__")) {
    await f.su.query(
      "insert into app.mcp_server_tools(server_id,organization_id,name,openclaw_name,input_schema) values($1,$2,$3,$4,$5) on conflict(server_id,name) do nothing",
      [f.notesId, f.orgA, tool.split("__")[1], tool, options.amount ?? { type: "object" }],
    );
  }
  return ok(
    f.victor.request("POST", policyPath, {
      scopeUnitId: null,
      toolPattern: tool,
      mode: "always",
      approverKind: "requester",
      quorum: {
        version: 1,
        groups,
        ...(options.amount
          ? {
              amount: {
                descriptorId: "payment-usd-v1",
                tiers: [{ atLeastMinor: 100, groups: [{ seats: 3, selectors }] }],
              },
            }
          : {}),
      },
    }),
    201,
  );
}
