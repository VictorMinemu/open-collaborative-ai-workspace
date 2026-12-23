import { InboxList } from "@ocw/contracts";
import { expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  createAdvancedJobs,
  ensureAdvancedRequest,
  FAKE_COMPOSIO_KEY,
  saveComposioKey,
  startAdvancedStack,
} from "../../testing-advanced";
import { ok } from "../../testing-connectors";

it("offers only a live admin their own advanced card, falling back to Settings before a card exists", async () => {
  const s = await startAdvancedStack();
  try {
    const { core } = s.stack.built;
    const organizationId = s.orgA;
    const userId = s.samId;
    const { requestId } = await core.db.withTenant({ organizationId, userId }, (tx) =>
      ensureAdvancedRequest(core, tx, { organizationId, userId, toolkit: "gmail", connectRequestId: null }),
    );
    const pending = async (client: TestClient) =>
      InboxList.parse(await ok(client.request("GET", "/api/v1/approvals-inbox"))).items.filter(
        (i) => i.type === "connection_request",
      );
    expect(await pending(s.sam)).toEqual([]);
    expect(await pending(s.eve)).toEqual([]);
    expect(await pending(s.victor)).toEqual([
      {
        type: "connection_request",
        request: {
          id: requestId,
          waitingCount: 1,
          openedAt: expect.any(String),
          expiresAt: expect.any(String),
        },
        pointer: null,
      },
    ]);
    const personal = await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
    await s.su.query("update app.agents set status='ready' where id=$1", [
      (personal.agent as { id: string }).id,
    ]);
    await createAdvancedJobs(core).notifyAdmins({ organizationId, requestId });
    const items = await pending(s.victor);
    expect(items).toHaveLength(1);
    expect(items[0]?.pointer?.conversationId).toBe(personal.dmId);
    expect(items[0]?.pointer?.route).toContain(items[0]?.pointer?.cardMessageId);
    await ok(saveComposioKey(s, FAKE_COMPOSIO_KEY));
    expect(await pending(s.victor)).toEqual([]);
  } finally {
    await s.stop();
  }
}, 180000);
