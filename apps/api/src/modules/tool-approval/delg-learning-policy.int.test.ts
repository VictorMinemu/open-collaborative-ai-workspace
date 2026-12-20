import { randomUUID } from "node:crypto";
import {
  AdaptiveCandidates,
  AdaptiveDisclosure,
  AdaptiveEnrollmentRequest,
  adaptiveEnrollmentChoices,
  privateAction,
} from "@ocw/contracts";
import { expect, it } from "vitest";
import {
  adaptiveFixture,
  installInventory,
  inventoryBot,
  adaptivePath as path,
} from "../../testing-adaptive";
import { privateChange } from "../../testing-delegation";
import { ok } from "../../testing-tool-approvals";

const setup = adaptiveFixture();
it("binds separate admin and member consent without disclosing other bots or authorizing automatic calls", async () => {
  const f = setup(),
    server = await installInventory(f),
    bot = await inventoryBot(f, server);
  const selected = {
    agentId: bot.agentId,
    installationId: server.id,
    descriptor: "inventory_availability",
    arguments: { id: 17 },
  };
  expect((await f.marta.request("POST", `${path}/nominate`, selected)).status).toBe(404);
  await ok(f.sam.request("POST", `${path}/nominate`, selected));
  const result = AdaptiveCandidates.parse(await ok(f.victor.request("GET", `${path}/review`)));
  const offer = result.items[0];
  if (!offer) throw new Error("Missing the owner's selection");
  expect(offer.requester.id).toBe(f.samId);
  expect(offer.agent.id).toBe(bot.agentId);
  const request = AdaptiveEnrollmentRequest.parse({
    ...selected,
    requesterId: f.samId,
    nominationId: offer.nominationId,
    revision: offer.revision,
    commitment: offer.commitment,
    reviewers: [f.martaId, f.luisId],
  });
  const enroll = `${path}/enroll`;
  const proof = async () =>
    privateChange(
      f.victor,
      await privateAction("adaptive.enroll", f.orgA, offer.revision, adaptiveEnrollmentChoices(request)),
    );
  expect((await f.victor.request("POST", enroll, request)).status).toBe(403);
  expect((await f.marta.request("POST", enroll, request)).status).toBe(403);
  for (const change of [
    { commitment: "0".repeat(64) },
    { reviewers: [f.samId] },
    { reviewers: [f.eveId] },
    { reviewers: [randomUUID()] },
    { arguments: { id: 18 } },
    { revision: offer.revision + 1 },
  ]) {
    expect((await f.victor.request("POST", enroll, { ...request, ...change })).status).not.toBe(200);
  }
  const auth = await proof();
  const disclosure = AdaptiveDisclosure.parse(await ok(f.victor.request("POST", enroll, request, auth)));
  expect((await f.victor.request("POST", enroll, request, auth)).status).not.toBe(200);
  expect(disclosure.reviewers.map((r) => r.id).sort()).toEqual(request.reviewers.sort());
  const ruleId = disclosure.ruleId;
  const stored = async () =>
    (await f.su.query("select enrolled_at,ended_at from app.adaptive_rules where id=$1", [ruleId])).rows[0];
  expect((await stored()).enrolled_at).toBeNull();
  const consent = { ruleId, revision: 1, commitment: disclosure.commitment, acknowledged: true };
  for (const person of [f.eve, f.victor, f.luis])
    expect((await person.request("POST", `${path}/consent`, consent)).status).not.toBe(200);
  expect(
    (await f.sam.request("POST", `${path}/consent`, { ...consent, commitment: "a".repeat(64) })).status,
  ).toBe(409);
  await ok(f.sam.request("POST", `${path}/consent`, consent));
  expect((await stored()).enrolled_at).not.toBeNull();
  expect((await f.sam.request("POST", `${path}/consent`, consent)).status).toBe(409);
  expect(
    (await f.su.query("select id from app.adaptive_activations where rule_id=$1", [ruleId])).rowCount,
  ).toBe(0);
  await ok(f.sam.request("POST", `${path}/end`, { ruleId, revision: 2 }));
  expect((await stored()).ended_at).not.toBeNull();
  expect(await f.stats()).toBe(0);
}, 120000);
