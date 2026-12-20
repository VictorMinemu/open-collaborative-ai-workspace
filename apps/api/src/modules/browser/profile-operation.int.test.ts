import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { aliasInput, saveProfile } from "../../testing-profiles";
import {
  browserPassword,
  heldFixture,
  operationProof,
  privatePath,
  privateStack,
  proceed,
} from "./private-testing";

const setup = privateStack();
const start = `${privatePath}/continue`;
it("requires an explicit one-use confirmation tied to the current requester, choice and protected tab", async () => {
  const l = setup(),
    { s } = l;
  const { operation, socket } = await heldFixture(l);
  try {
    const before = s.sandboxd.stats().calls.contextPrivate;
    expect((await s.sam.request("POST", start, operation)).status).toBe(403);
    const wrong = await operationProof(l, { ...operation, generation: randomUUID() });
    expect((await s.sam.request("POST", start, operation, wrong)).status).toBe(403);
    const opts = await operationProof(l, operation);
    for (const other of [s.alex, s.eve, s.victor])
      expect((await other.request("POST", start, operation, opts)).status).toBe(403);
    expect(s.sandboxd.stats().calls.contextPrivate).toBe(before);
    const responses = await Promise.all([
      s.sam.request("POST", start, operation, opts),
      s.sam.request("POST", start, operation, opts),
    ]);
    expect(responses.filter((r) => r.status === 200).map((r) => r.body)).toEqual([{ status: "ready" }]);
    expect(s.sandboxd.stats().calls.contextPrivate).toBe((before ?? 0) + 1);
    expect((await s.su.query("select id from app.browser_sessions")).rowCount).toBe(0);
  } finally {
    socket.close();
  }
});
it("switches to private manual recovery for an unregistered synthetic identity without exporting a page", async () => {
  const l = setup(),
    { s } = l;
  const id = await saveProfile(s.sam, aliasInput(), browserPassword);
  const { operation, socket } = await heldFixture(l, id);
  try {
    const before = s.sandboxd.stats().calls.contextExportState;
    const result = await proceed(l, operation);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ status: "manual" });
    expect(s.sandboxd.stats().calls.contextExportState).toBe(before);
    expect((await s.su.query("select id from app.browser_sessions")).rowCount).toBe(0);
    expect(
      (await s.su.query("select closed_at from app.browser_contexts where id=$1", [operation.contextId]))
        .rows[0].closed_at,
    ).toBeTruthy();
  } finally {
    socket.close();
  }
});
it("refuses policy loss, changed service or changed origin before a private intent", async () => {
  const l = setup(),
    { s } = l;
  for (const changed of ["service", "origin", "policy"]) {
    const { operation, socket } = await heldFixture(l);
    try {
      if (changed === "service")
        await s.su.query("update app.signin_profiles set service_revision=2 where id=$1", [
          operation.profileId,
        ]);
      if (changed === "origin")
        await s.su.query("update app.browser_contexts set host='other.ocw.test' where id=$1", [
          operation.contextId,
        ]);
      if (changed === "policy")
        await s.su.query("update app.sandbox_policies set enabled=false where organization_id=$1", [s.orgA]);
      const before = s.sandboxd.stats().calls.contextPrivate;
      const r = await proceed(l, operation);
      expect(r.status).toBe(409);
      expect(s.sandboxd.stats().calls.contextPrivate).toBe(before);
    } finally {
      if (changed === "policy")
        await s.su.query("update app.sandbox_policies set enabled=true where organization_id=$1", [s.orgA]);
      socket.close();
    }
  }
});
