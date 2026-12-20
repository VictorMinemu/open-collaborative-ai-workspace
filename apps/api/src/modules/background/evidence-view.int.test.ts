import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";
import { createPermissionService } from "../organization";
import { projectClaims } from "./evidence-view";

const f = useBackground();
it("checks every reader again and withholds the claim and labels after an audience or version change", async () => {
  const { s, core, boardId, channelId } = f.get();
  const msg = await ok(
    s.sam.request("POST", `/api/v1/conversations/${boardId}/messages`, {
      body: "Follow-up fact",
      threadRootId: f.get().cardId,
      clientMessageId: randomUUID(),
    }) as Promise<Res>,
  );
  expect(msg.threadId).toBe(f.get().cardId);
  const actor = { organizationId: s.orgA, userId: s.samId };
  const reference = { kind: "message", id: msg.id as string, version: "1" } as const;
  const claims = [{ text: "Confidential result", references: [reference] }];
  const view = (conversationId = channelId, as = actor) =>
    core.db.withTenant(as, (tx) =>
      projectClaims(
        tx,
        { core, perms: createPermissionService(core) },
        { agentId: s.scoutId, conversationId },
        claims,
      ),
    );
  expect(await view()).toMatchObject([
    {
      text: "Confidential result",
      evidence: [
        {
          link: { kind: "message", conversationId: boardId, conversationKind: "channel", messageId: msg.id },
        },
      ],
    },
  ]);
  const hidden = [{ text: null, evidence: [] }];
  expect(await view(channelId, { organizationId: s.orgB, userId: s.eveId })).toEqual(hidden);
  await ok(
    s.victor.request("POST", `/api/v1/channels/${channelId}/members`, {
      kind: "user",
      id: s.alexId,
    }) as Promise<Res>,
  );
  expect(await view()).toEqual(hidden);
  expect(await view(boardId)).not.toEqual(hidden);
  await ok(s.sam.request("PATCH", `/api/v1/messages/${msg.id}`, { body: "Changed" }) as Promise<Res>);
  expect(await view(boardId)).toEqual(hidden);
});
