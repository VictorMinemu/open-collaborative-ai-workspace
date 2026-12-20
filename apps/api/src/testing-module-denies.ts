import {
  CreatePermissionRuleRequest,
  DelegationPolicyRevision,
  delegationRuleChoices,
  Ok,
  PermissionRuleList,
  privateAction,
} from "@ocw/contracts";
import type { TestClient } from "./testing";
import { privateProof } from "./testing-vault";

/** Reverse only the fixture's own denies, using one real administrator confirmation per protected change. */
export async function removeModuleDenies(
  admin: TestClient,
  organizationId: string,
  password: string,
  ids: readonly string[],
) {
  const route = "/api/v1/permission-rules";
  const { rules } = PermissionRuleList.parse((await admin.request("GET", route)).body);
  for (const id of ids) {
    const rule = rules.find((r) => r.id === id);
    if (rule?.effect !== "deny") throw new Error("Expected the fixture's deny rule");
    const path = `${route}/${id}`;
    let confirmation: Awaited<ReturnType<typeof privateProof>> | undefined;
    if (
      rule.permission.startsWith("bot.delegate_") ||
      (rule.subjectKind === "user" && ["bot.configure", "bot.manage_unit"].includes(rule.permission))
    ) {
      const { revision } = DelegationPolicyRevision.parse(
        (await admin.request("GET", `${route}/delegation-revision`)).body,
      );
      const choices = delegationRuleChoices(CreatePermissionRuleRequest.parse(rule), id);
      const action = await privateAction("delegation.rule", organizationId, revision, choices);
      confirmation = await privateProof(admin, password, action);
    }
    const response = await admin.request("DELETE", path, undefined, confirmation);
    if (response.status !== 200) throw new Error(`Removing a fixture deny returned ${response.status}`);
    Ok.parse(response.body);
  }
}
