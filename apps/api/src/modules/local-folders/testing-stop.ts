import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { canonicalJson, FolderCommand, type FolderGeneration } from "@ocw/contracts";
import { expect } from "vitest";
import type { SnapshotStack } from "./testing-snapshot";

export async function registerRoot(f: SnapshotStack, bot = false) {
  const folderId = randomUUID(),
    nonce = randomUUID();
  const r = await f.post("consent", {
    ...f.registration,
    folderId,
    nonce,
    alias: "Test " + folderId.slice(0, 6),
    grants: bot ? [{ agentId: f.agentId, requesterId: f.ownerId, rights: ["list"] }] : [],
  });
  expect(r.status).toBe(200);
  return { folderId, nonce };
}
export function ownerClose(
  f: SnapshotStack,
  g: FolderGeneration,
  action: "return" | "discard" = "return",
  person = f.owner,
) {
  return person.request("POST", "/api/v1/local-folders/sessions/" + g.preparationId + "/close", {
    generation: g.generation,
    sessionId: g.phase === "execution" ? g.sessionId : null,
    action,
  });
}
export async function stopFor(f: SnapshotStack, g: FolderGeneration) {
  const frame = await f.host.next(
    (r) =>
      r.kind === "folder.command" &&
      (r.payload as { action?: string })?.action === "stop" &&
      (r.payload as { generation?: FolderGeneration }).generation?.preparationId === g.preparationId,
  );
  const cmd = FolderCommand.parse(frame.payload);
  if (cmd.action !== "stop") throw Error("Missing stop");
  expect(cmd.generation).toEqual(g);
  expect(cmd.operationId).toBe(cmd.stopId);
  return cmd;
}
export async function leaseFor(f: SnapshotStack, g: FolderGeneration) {
  return (
    await f.seed.query("select * from app.local_folder_leases where preparation_id=$1", [g.preparationId])
  ).rows[0];
}
export function signStopped(closure: unknown, state: "staged" | "partial" | "absent" = "staged") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const evidence = {
    kind: "stopped",
    closure,
    quiescent: true,
    state,
    highWater: (closure as { generation: FolderGeneration }).generation.generation,
  };
  return {
    evidence,
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    signature: sign(null, Buffer.from(canonicalJson(evidence)), privateKey).toString("base64"),
  };
}
export const stopPath = (id: string) => "stops/" + id + "/";
export async function proofFor(
  f: SnapshotStack,
  g: FolderGeneration,
  id: string,
  state?: "staged" | "partial" | "absent",
) {
  const r = await f.server(stopPath(id) + "grant", { generation: g });
  expect(r.status).toBe(200);
  const grant = await r.json();
  expect(grant).toMatchObject({ generation: g, stopId: id });
  return signStopped(grant, state);
}
