import { randomUUID } from "node:crypto";
import { PRIVATE_CONFIRMATION_HEADER, privateAction } from "@ocw/contracts";
import { expect, it } from "vitest";
import { confirmPrivateAction } from "../modules/identity";
import { WEB_ORIGIN } from "../testing";
import { keysFixture } from "../testing-keys";
import { auditedChange, reviewEvent } from "./delegation-boundary";
import { forbidden } from "./errors";

const setup = keysFixture();
it("one proof covers one current browser selection, with durable evidence on rollback", async () => {
  const { stack, orgA, sam, samId, victorId, keeperId, su, eve } = setup();
  const { core } = stack.built;
  const auth = await core.identity.authenticate({ cookie: sam.cookieHeader });
  const other = await core.identity.authenticate({ cookie: eve.cookieHeader });
  if (!auth || !other) throw new Error("fixture lacks authenticated members");
  const resourceId = randomUUID(),
    correlationId = randomUUID();
  const action = await privateAction("delegation.confirm", resourceId, 1, { agentId: keeperId });
  const changed = await privateAction("delegation.confirm", resourceId, 1, { agentId: randomUUID() });
  const proof = (
    await sam.request("POST", "/api/v1/me/private-actions", {
      currentPassword: "yet-another-long-password",
      action,
    })
  ).body?.proof;
  if (typeof proof !== "string") throw new Error("fixture lacks proof");
  const headers = { cookie: sam.cookieHeader, origin: WEB_ORIGIN, [PRIVATE_CONFIRMATION_HEADER]: proof };
  const confirm = (override: Record<string, string> = {}, expected = action, as = auth) =>
    confirmPrivateAction(core, { auth: as, headers: { ...headers, ...override } }, expected);
  for (const forbiddenAttempt of [
    () => confirm({}, changed),
    () => confirm({}, action, other),
    () => confirm({ origin: "https://elsewhere.invalid" }),
    () => confirm({ authorization: "Bearer test" }),
    () => confirm({ cookie: "" }),
  ])
    await expect(forbiddenAttempt()).rejects.toMatchObject({ statusCode: 403 });
  const event = reviewEvent("delegation.confirm", {
    resourceId,
    revision: 1,
    requesterId: samId,
    reviewerId: victorId,
    agentId: keeperId,
    correlationId,
  });
  const errorText = randomUUID();
  await expect(
    auditedChange(core, auth, event, async (tx) => {
      await confirm();
      await core.audit.record(tx, event);
      throw forbidden(errorText, "sensitive_detail");
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  await expect(confirm()).rejects.toMatchObject({ statusCode: 403 });
  const { rows } = await su.query(
    "select actor_id,agent_id,result,metadata from app.audit_events where organization_id=$1 and resource_id=$2",
    [orgA, resourceId],
  );
  expect(rows).toEqual([
    {
      actor_id: samId,
      agent_id: keeperId,
      result: "denied",
      metadata: expect.objectContaining({
        correlationId,
        requesterId: samId,
        reviewerId: victorId,
        reason: "denied",
        revision: 1,
      }),
    },
  ]);
  for (const sample of [errorText, proof, "sensitive_detail"])
    expect(JSON.stringify(rows)).not.toContain(sample);
});

it("revocation invalidates a previously verified session", async () => {
  const { stack, dana, su } = setup();
  const { core } = stack.built;
  const cookie = dana.cookieHeader;
  const auth = await core.identity.authenticate({ cookie });
  if (!auth) throw new Error("missing fixture session");
  const action = await privateAction("adaptive.enroll", auth.organizationId, 1, {});
  const proof = (
    await dana.request("POST", "/api/v1/me/private-actions", {
      currentPassword: "yet-another-long-password",
      action,
    })
  ).body?.proof;
  if (typeof proof !== "string") throw new Error("missing fixture proof");
  await su.query("delete from auth.session where id=$1", [auth.sessionId]);
  await expect(
    confirmPrivateAction(
      core,
      { auth, headers: { cookie, origin: WEB_ORIGIN, [PRIVATE_CONFIRMATION_HEADER]: proof } },
      action,
    ),
  ).rejects.toMatchObject({ statusCode: 403 });
});
