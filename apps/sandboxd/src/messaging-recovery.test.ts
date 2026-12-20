import { randomUUID } from "node:crypto";
import { brokerGrant } from "@ocw/contracts/messaging-wire";
import { expect, it } from "vitest";
import { createMessagingBroker } from "./messaging";
import { brokerFixture, scope, secret } from "./testing/messaging";

it("sweeps only owned workers after a restart, leaves foreign projects and sandboxes untouched", async () => {
  const f = brokerFixture(),
    b = createMessagingBroker(f.config),
    a = scope();
  await b.open(brokerGrant(secret, "open", a, Date.now() + 50000));
  f.nodes.set("other", {
    Id: "outside",
    Name: "/other",
    Labels: { "ocw.namespace": "foreign", "ocw.messaging": "1" },
  });
  f.nodes.set("bot", {
    Id: "bot",
    Name: "/bot",
    Labels: { "ocw.namespace": f.config.ns, "ocw.sandbox": "1" },
  });
  const recovered = createMessagingBroker(f.config);
  await recovered.sweep();
  expect([...f.nodes.keys()]).toEqual(["other", "bot"]);
  expect(f.networks.size).toBe(0);
  await b.close();
  await recovered.close();
});
it("fences first and quarantines uncertain termination before a replacement", async () => {
  const f = brokerFixture(),
    b = createMessagingBroker(f.config),
    a = scope();
  const previous = await b.open(brokerGrant(secret, "open", a, Date.now() + 60000));
  const newer = { ...a, epoch: a.epoch + 1, writer: randomUUID() };
  f.holdStop(true);
  await expect(b.open(brokerGrant(secret, "open", newer, Date.now() + 70000))).rejects.toThrow();
  expect(f.steps.indexOf("detach")).toBeLessThan(f.steps.indexOf("stop"));
  expect(f.nodes.size).toBe(1);
  f.holdStop(false);
  await b.open(brokerGrant(secret, "open", newer, Date.now() + 80000));
  await previous.close();
  expect(f.nodes.size).toBe(1);
  await b.sweep(Date.now() + 100000);
  expect(f.nodes.size + f.networks.size).toBe(0);
  await b.close();
});
