import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { API_DRAFT_REFUSAL_SENTENCES } from "../../packages/contracts/src/api-connector-draft";
import { expectNoSeriousA11y } from "../support/a11y";
import { CONNECT_CARD, cardMessageId, connectionStatus } from "../support/connect";
import {
  apiCall,
  apiSpace,
  approvedAction,
  fakeRest,
  SERVICE,
  saveApiDraft,
  scriptApiDraftTurn,
  scriptEditTurn,
  scriptHostileDraftTurn,
  startApiWorkSession,
  workZoneApiCall,
} from "../support/connectors-api";
import { askAgent, replyAndFinish } from "../support/files-turns";
import { test as base } from "../support/keys-test";
import { captureReview, expectNoSidewaysScroll } from "../support/layout";
import { grantErp } from "../support/watched";
import { ADMIN } from "./env";

type Space = Awaited<ReturnType<typeof apiSpace>>;
const test = base.extend<{ space: Space }>({
  space: async ({ browser }, use, info) => {
    const space = await apiSpace(browser, info.project.name);
    try {
      await use(space);
    } finally {
      await space.close();
    }
  },
});
test.describe.configure({ mode: "default", timeout: 150000 });
test.use({ trace: "off", video: "off", screenshot: "off" });
const wait = { timeout: 30000 };
const stats = async (method: string) => (await fakeRest.stats()).requests.filter((r) => r.method === method);
const approval = '[data-testid="agent-card"][data-kind="approval"]';

test("drafts three actions from the documentation, saves the key and reads in chat", async ({
  space,
}, info) => {
  const { page, cell, bot, api } = space;
  const { card } = await scriptApiDraftTurn(space);
  const preview = card.getByTestId("api-connector-preview");
  const host = preview.getByTestId("api-host");
  await expect(host).toHaveText("Your key is sent only to fake-rest.");
  await expect(preview.getByRole("listitem")).toHaveCount(3);
  await expect(preview.getByRole("listitem").filter({ hasText: /create/i })).toContainText("Changes data");
  await expect(preview).toContainText("Drafted from the documentation at fake-rest.");
  await expect(preview).toContainText("Anything that changes data asks you first.");
  const details = preview.getByRole("button", { name: "Details", exact: true });
  await details.click();
  await expect(preview).toContainText("POST /rest/v1/items");
  await details.click();
  await expectNoSidewaysScroll(page, "API draft");
  await expectNoSeriousA11y(page, CONNECT_CARD, { requireAxe: true });
  await card.scrollIntoViewIfNeeded();
  const field = card.getByTestId("connect-secret-field");
  const submit = card.getByTestId("connect-secret-submit");
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("type", "password");
  await expect(submit).toHaveText("Connect");
  await expect(host).toBeInViewport();
  for (const target of [field, submit]) {
    await expect(target).toBeInViewport();
    if (info.project.name === "mobile")
      expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
  const stem = `0744-draft-${page.viewportSize()?.width}`;
  await captureReview(page, stem);
  if (process.env.OCW_KEYS_PRIVATE !== "1")
    await info.attach(stem, {
      body: await page.screenshot({ animations: "disabled", scale: "css" }),
      contentType: "image/png",
    });
  const server = await saveApiDraft(space);
  // Saving an account grants no tool permissions to a bot.
  await grantErp(api, bot.id, server, ["list_items"]);
  const turn = await askAgent(cell, api, bot.dmId, "List my items.");
  const read = await apiCall(space, turn, server.safeName, "list_items", {});
  expect(read.status).toBe(200);
  expect(read.body.content).toContain("First item");
  await replyAndFinish(cell, turn, "Found the first item.");
  expect((await stats("GET")).at(-1)).toMatchObject({ path: "/rest/v1/items", authKind: "api_key_header" });
});

test("clears a rejected key, retries and asks before creating exactly one item in chat", async ({
  space,
}) => {
  const { page, cell, api, bot } = space;
  const { card } = await scriptApiDraftTurn(space);
  const field = card.getByTestId("connect-secret-field");
  await fakeRest.setKey(randomUUID());
  await field.fill("incorrect-synthetic-key");
  await card.getByTestId("connect-secret-submit").click();
  await expect(card.getByTestId("connect-error")).toContainText("That key didn't work", wait);
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  expect(await connectionStatus(api, SERVICE)).toBeNull();
  const server = await saveApiDraft(space);
  await grantErp(api, bot.id, server, ["create_item"]);
  const turn = await askAgent(cell, api, bot.dmId, "Create the second item.");
  const call = randomUUID(),
    args = { name: "Second item" };
  const held = await apiCall(space, turn, server.safeName, "create_item", args, call);
  expect(held.body.error?.code).toBe("approval_required");
  await replyAndFinish(cell, turn, "Please approve this change.");
  const pending = page.locator(approval).last();
  await expect(pending).toBeVisible(wait);
  const message = await cardMessageId(pending);
  expect(await stats("POST")).toHaveLength(0);
  await pending.getByTestId("agent-card-approve").click();
  await page.getByRole("dialog").getByRole("button", { name: "Approve", exact: true }).click();
  const decision = await approvedAction(space, message);
  expect(decision.cardAction.grant?.tool).toBe(server.safeName + "__create_item");
  const applied = await apiCall(space, decision, server.safeName, "create_item", args, call);
  expect(applied.status).toBe(200);
  expect(applied.body.content).toContain("Second item");
  await replyAndFinish(cell, decision, "Created the second item.");
  expect(await stats("POST")).toEqual([
    { path: "/rest/v1/items", method: "POST", authKind: "api_key_header", queryKeys: [] },
  ]);
});

for (const kind of ["secret", "host"] as const) {
  test("refuses an unsafe " + kind + " without posting a card", async ({ space }) => {
    const answer = await scriptHostileDraftTurn(space, kind);
    expect(answer.code).toBe("api_definition_refused");
    expect(answer.codes).toContain(kind === "secret" ? "secret" : "host_scheme");
    await expect(
      space.page.getByText(API_DRAFT_REFUSAL_SENTENCES.api_definition_refused, { exact: true }),
    ).toBeVisible(wait);
    await expect(space.page.locator(CONNECT_CARD)).toHaveCount(0);
    expect(await connectionStatus(space.api, SERVICE)).toBeNull();
    expect((await fakeRest.stats()).requests).toHaveLength(0);
  });
}
test("edits an existing connection and gates the new delete action", async ({ space }) => {
  const { page, cell, api, bot } = space;
  await scriptApiDraftTurn(space);
  const server = await saveApiDraft(space);
  await scriptEditTurn(space, server.safeName);
  const card = page.locator(CONNECT_CARD).last();
  await expect(card.getByTestId("connect-card")).toHaveAttribute("data-widget", "confirm", wait);
  await expect(card).toContainText("1 added");
  await expect(card.getByTestId("api-connector-preview")).toContainText("Added delete_item");
  await card.getByRole("button", { name: "Update", exact: true }).click();
  await expect(card.getByTestId("connect-card")).toHaveAttribute("data-widget", "receipt", wait);
  await expect(card.getByTestId("agent-card-status")).toHaveText("Updated");
  const updated = await approvedAction(space, await cardMessageId(card));
  await replyAndFinish(cell, updated, "Updated the connection.");
  await grantErp(api, bot.id, server, ["delete_item"]);
  const turn = await askAgent(cell, api, bot.dmId, "Delete item 1.");
  const held = await apiCall(space, turn, server.safeName, "delete_item", { id: "1" });
  expect(held.body.error?.code).toBe("approval_required");
  await replyAndFinish(cell, turn, "Review before deleting.");
  await expect(page.locator(approval)).toBeVisible(wait);
  expect(await stats("DELETE")).toHaveLength(0);
});

test("reads in Work Zone and waits for Allow before a single write", async ({ space }) => {
  const { page, api } = space;
  await scriptApiDraftTurn(space);
  await saveApiDraft(space);
  const session = await startApiWorkSession(page, api, { mode: "default" });
  try {
    const before = (await stats("GET")).length;
    const read = await workZoneApiCall(session, "list_items");
    expect(read).toMatchObject({
      status: "ok",
      isError: false,
      content: expect.stringContaining("First item"),
    });
    expect((await stats("GET")).slice(before)).toEqual([
      { method: "GET", path: "/rest/v1/items", authKind: "api_key_header", queryKeys: [] },
    ]);
    const rows = page.getByTestId("event-stream").getByTestId("connector-call");
    await expect(rows.first()).toContainText(/Fake Items · List items · as your account/iu, wait);
    const pending = workZoneApiCall(session, "create_item", { name: "From Work Zone" });
    const allow = page.getByTestId("connector-approval-banner").getByTestId("connector-allow");
    await expect(allow).toBeEnabled(wait);
    expect(await stats("POST")).toHaveLength(0);
    await allow.click();
    expect(await pending).toMatchObject({ status: "ok", isError: false });
    await expect(rows.nth(1)).toContainText("Allowed by " + ADMIN.name, wait);
    expect(await stats("POST")).toEqual([
      { path: "/rest/v1/items", method: "POST", authKind: "api_key_header", queryKeys: [] },
    ]);
    session.runtime.finish(session.id);
  } finally {
    await session.stop();
  }
});
