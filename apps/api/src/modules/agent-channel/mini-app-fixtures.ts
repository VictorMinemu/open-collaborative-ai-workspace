import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { startTestStorage } from "../../testing-storage";

/** A real delivered turn and session, isolated object storage, and no outside provider. */
export async function miniAppAgentStack(): Promise<SandboxStack> {
  const storage = await startTestStorage();
  try {
    const base = await startSandboxStack({
      env: { ...storage.env, OCW_APP_VIEWER_ORIGIN: "http://viewer.localhost:4999" },
    });
    return {
      ...base,
      async stop() {
        try {
          await base.stop();
        } finally {
          await storage.stop();
        }
      },
    };
  } catch (error) {
    await storage.stop();
    throw error;
  }
}

import { ok } from "../../testing-skills";

/** A channel with every reader known and the scout explicitly enrolled. */
export async function appChannel(s: SandboxStack, name: string, members: string[] = [s.samId, s.alexId]) {
  const { id } = await ok(s.victor.request("POST", "/api/v1/channels", { name, visibility: "private" }));
  const path = "/api/v1/channels/" + id;
  for (const member of members)
    await ok(s.victor.request("POST", path + "/members", { kind: "user", id: member }));
  await ok(s.victor.request("POST", path + "/members", { kind: "agent", id: s.scoutId }));
  return id as string;
}

import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppManifest, type MiniAppTarget } from "@ocw/contracts";
import { grantFixture } from "../mini-apps/fixtures";
import { currentRelease, decideAs, proposeAs } from "../mini-apps/review-fixtures";

export async function agentRelease(
  s: SandboxStack,
  target: MiniAppTarget | null = { kind: "person", id: s.samId },
  input: { manifest: MiniAppManifest; source: string } = inspectionExample,
) {
  const review = await proposeAs(s.sam, { ...input, requestId: randomUUID() });
  if ((await decideAs(s.victor, review)).status !== "applied")
    throw new Error("Expected an approved release");
  const admin = { ...s, samId: s.victorId };
  const release = await currentRelease(admin, review.appId);
  const grant = target
    ? await grantFixture(admin, review.appId, target, release.compiled.manifest.collections)
    : null;
  return { ...release, grant };
}
export const appTurn = async (s: SandboxStack, conversationId = s.samDm) =>
  s.turnOf(s.sam, conversationId, s.scoutId, { body: "@scout plan our visits " + randomUUID().slice(0, 6) });
