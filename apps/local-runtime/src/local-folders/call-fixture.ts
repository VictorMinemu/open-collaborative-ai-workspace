import { randomUUID } from "node:crypto";
import {
  canonicalJson,
  type FolderCallClaim,
  type FolderGrant,
  FolderOperationReply,
  type FolderOperationResult,
  type FolderRight,
  type LocalFolderCall,
} from "@ocw/contracts";
import { FolderCommands, type FolderConnection } from "./commands.js";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { FolderRoots } from "./roots.js";

export async function callFixture(rights: FolderRight[]) {
  const f = await nativeFixture();
  const ownerId = randomUUID(),
    organizationId = randomUUID(),
    deviceId = randomUUID(),
    agentId = randomUUID(),
    eventId = randomUUID();
  const pairing = {
    ownerId,
    organizationId,
    deviceId,
    origin: "https://app.example.test",
    pairingId: randomUUID(),
  };
  const roots = new FolderRoots(f.vault, pairing, f.helper);
  const { folderId, alias } = await roots.register(f.root, "Test files");
  const grant: FolderGrant = { agentId, requesterId: ownerId, rights };
  const nonce = randomUUID();
  await roots.update(folderId, async (row) => ({ ...row, revision: 1, nonce, grants: [grant] }));
  const history: FolderOperationResult[] = [];
  const review = { approvalId: randomUUID(), actionHash: "3".repeat(64) };
  const controls = {
    connected: true,
    permit: true,
    delay: false,
    loseReply: false,
    disconnectAtPermit: false,
    permits: 0,
  };
  let current: FolderCallClaim;
  const cloud: FolderConnection = {
    linkId: randomUUID(),
    current: () => controls.connected,
    async request(route, body) {
      if (!route)
        return { folders: [{ folderId, alias, revision: 1, nonce, grants: [grant], revokedAt: null }] };
      if (route === "consent") return { ...(body as Record<string, unknown>), revokedAt: null };
      if (route.endsWith("/claim")) return current;
      if (route.endsWith("/permit")) {
        controls.permits++;
        if (controls.disconnectAtPermit) controls.connected = false;
        if (!controls.permit) throw Error("denied");
        return {
          actionHash: current.actionHash,
          nonce: current.nonce,
          revision: 1,
          validUntil: new Date(Date.now() + (controls.delay ? -1000 : 1500)).toISOString(),
        };
      }
      if (route.endsWith("/result")) {
        if (controls.loseReply) throw Error("delivery failed");
        history.push(FolderOperationReply.parse(body).result);
        return { ok: true };
      }
      throw new Error("unexpected call");
    },
  };
  const commands = new FolderCommands(roots, cloud);
  const make = (
    call: LocalFolderCall,
    action: "read" | "review" | "write",
    extra: Partial<FolderCallClaim> = {},
  ) => {
    const raw = {
      operationId: randomUUID(),
      nonce: randomUUID(),
      organizationId,
      ownerId,
      deviceId,
      requesterId: ownerId,
      agentId,
      eventId,
      folderId,
      revision: 1,
      call,
      expiresAt: new Date(Date.now() + 15000).toISOString(),
      ...(action === "read" ? {} : { review }),
      ...extra,
    };
    current = { ...raw, actionHash: sha256(canonicalJson(raw)) };
    return { action, folderId, revision: 1, operationId: current.operationId };
  };
  const run = async (
    call: LocalFolderCall,
    action: "read" | "review" | "write" = "read",
    extra?: Partial<FolderCallClaim>,
  ) => {
    const ok = await commands.handle(make(call, action, extra));
    return ok ? history.at(-1) : undefined;
  };
  return { ...f, pairing, roots, folderId, run, make, commands, cloud, controls, history };
}
