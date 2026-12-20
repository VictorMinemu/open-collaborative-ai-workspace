import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS } from "@ocw/contracts";
import { type Fixture, ok, seedTurn } from "./testing-tool-approvals";
import { confirmedVault } from "./testing-vault";
export const keyOwnerPassword = "yet-another-long-password";
export async function keyUseFixture(f: Fixture, fixtureHost?: string, keyValue: string = randomUUID()) {
  const turn = await seedTurn(f);
  await f.su.query("update app.agent_turns set tools=$1 where event_id=$2", [
    [BUILTIN_TOOLS.httpRequest],
    turn.eventId,
  ]);
  const key = await ok(
    confirmedVault(f.sam, keyOwnerPassword, "POST", "/api/v1/keychain", {
      name: `Synthetic ${randomUUID().slice(0, 8)}`,
      scope: "personal",
      kind: "api_key",
      value: keyValue,
      allowedHosts: [fixtureHost ?? "api.example.test"],
      agentIds: [f.keeperId],
    }),
    201,
  );
  const core = f.stack.built.core;
  const tenant = { organizationId: f.orgA, userId: f.samId };
  const input = {
    eventId: turn.eventId,
    vaultItemId: String(key.id),
    args: {
      handle: String(key.handle),
      method: "GET" as const,
      url: fixtureHost
        ? `http://${fixtureHost}/v1/private?q=omitted`
        : "https://api.example.test/v1/private?q=omitted",
    },
  };
  return { core, tenant, input, turn };
}
