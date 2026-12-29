import { expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { startTicketService } from "../support/work-zone-connectors";
import { ADMIN, shot } from "./env";

/**
 * ADR-0173: an app that shows and files tickets of a connected service. Each person allows it once with their own
 * account, sees every change before it is sent, and takes it back. The service counts what really arrives.
 */

const html = `
<style>#found { margin: var(--space) 0 }</style>
<div class="row between"><h1>Help desk</h1><button class="primary" id="new">New ticket</button></div>
<div id="found" class="card">…</div>
<button id="again" class="btn" hidden>Try again</button>
<dialog id="box"><form class="stack">
  <label>Title <input name="title" required></label>
  <div class="row end"><button type="button" id="no">Close</button><button class="primary">File it</button></div>
</form></dialog>
<script>
const at = (id) => document.getElementById(id);
const desk = ocw.service("desk");
async function show() {
  at("again").hidden = true;
  try {
    const { text } = await desk.call("search_tickets", { query: "open" });
    at("found").textContent = text;
  } catch (error) {
    at("found").textContent = error.message;
    at("again").hidden = false;
  }
}
at("again").addEventListener("click", show);
at("new").addEventListener("click", () => at("box").showModal());
at("no").addEventListener("click", () => at("box").close());
document.querySelector("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const { text } = await desk.call("create_ticket", { subject: event.target.title.value });
    at("box").close();
    ocw.toast(text);
  } catch (error) {
    ocw.toast(error.message, "error");
  }
});
show();
</script>`;
const frameOf = (page: Page) => page.getByTestId("app-frame").contentFrame();

test("an app reads and files tickets with each person's own account, and only with their word", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const at = info.project.name;
  const service = `Tickets ${at}`;
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const tickets = await startTicketService();
  let serverId = "";
  let appId = "";
  const ada = await openAs(browser, ADMIN, at);
  const sam = await openAs(browser, SAM, at);
  try {
    const created = await admin.post("/api/v1/mcp-servers", {
      data: {
        name: service,
        transport: "streamable-http",
        url: tickets.url,
        authMode: "per_member_secret",
        memberHeaderName: "Authorization",
        memberHeaderPrefix: "Bearer ",
        personalAllowed: true,
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    serverId = (await created.json()).id;
    const account = await admin.post(`/api/v1/connectors/${serverId}/accounts`, {
      data: { label: "Ada at work", secret: "synthetic-key" },
    });
    expect(account.status(), await account.text()).toBe(200);
    const made = await admin.post("/api/v1/apps", {
      data: {
        name: "Help desk",
        icon: "🎫",
        description: "Tickets of the help desk",
        collections: [],
        services: [{ key: "desk", service, tools: ["search_tickets", "create_ticket"] }],
        html,
      },
    });
    expect(made.status(), await made.text()).toBe(200);
    appId = (await made.json()).appId;
    const shared = await admin.post(`/api/v1/apps/${appId}/shares`, {
      data: { shares: [{ kind: "person", id: samId, role: "use" }] },
    });
    expect(shared.status(), await shared.text()).toBe(200);

    // The first look asks, and nothing has left yet.
    await ada.page.goto(`${BASE_URL}/mini-apps/${appId}`);
    const allow = ada.page.getByTestId("app-service-allow");
    await expect(allow.getByText("Ada at work")).toBeVisible();
    await expect(allow.getByText("Reads without asking again")).toBeVisible();
    await expect(allow.getByText("Asks you each time")).toBeVisible();
    await expect(allow.getByText("Create ticket")).toBeVisible();
    await shot(ada.page, `36-service-allow-${at}`);
    await expectNoSeriousA11y(ada.page, "[data-testid=app-service-allow]");
    await allow.getByRole("button", { name: "Not now" }).click();
    const hers = frameOf(ada.page);
    await expect(hers.locator("#found")).toHaveText("You have not let this app use that service.");
    expect(tickets.calls).toEqual([]);

    // A no stands. She changes her mind in the app's menu.
    await hers.getByRole("button", { name: "Try again" }).click();
    await expect(allow).toHaveCount(0);
    await ada.page.getByRole("button", { name: "App options" }).click();
    await ada.page.getByTestId("app-services").click();
    const list = ada.page.getByTestId("app-services-dialog");
    await expect(list.getByText("Not allowed")).toBeVisible();
    await list.getByRole("button", { name: `Allow ${service}` }).click();
    await allow.getByRole("button", { name: "Allow" }).click();
    await expect(list.getByText("Ada at work")).toBeVisible();
    await shot(ada.page, `36-service-list-${at}`);
    await list.getByRole("button", { name: "Close", exact: true }).first().click();
    await hers.getByRole("button", { name: "Try again" }).click();
    await expect(hers.locator("#found")).toHaveText("3 tickets found");
    expect(tickets.calls).toHaveLength(1);

    // A change is shown whole, and goes out only once she presses Send.
    await hers.getByRole("button", { name: "New ticket" }).click();
    await hers.getByLabel("Title").fill("The printer is on fire");
    await hers.getByRole("button", { name: "File it" }).click();
    const confirm = ada.page.getByTestId("app-service-confirm");
    await expect(confirm).toContainText("The printer is on fire");
    await expect(confirm).toContainText("Ada at work");
    await shot(ada.page, `36-service-confirm-${at}`);
    await expectNoSeriousA11y(ada.page, "[data-testid=app-service-confirm]");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(hers.getByText("Nothing was sent.")).toBeVisible();
    expect(tickets.calls).toHaveLength(1);
    await hers.getByRole("button", { name: "File it" }).click();
    await confirm.getByRole("button", { name: "Send" }).click();
    await expect(hers.getByText("Ticket 4821 created")).toBeVisible();
    expect(tickets.calls.slice(1)).toEqual([
      { tool: "create_ticket", arguments: { subject: "The printer is on fire" } },
    ]);
    await shot(ada.page, `36-service-app-${at}`);

    // Somebody else has no account of his own, and gets nobody else's.
    await sam.page.goto(`${BASE_URL}/mini-apps/${appId}`);
    await expect(sam.page.getByRole("dialog", { name: `Connect ${service} first` })).toBeVisible();
    await shot(sam.page, `36-service-connect-first-${at}`);
    expect(tickets.calls).toHaveLength(2);

    // What she takes back is asked again.
    await ada.page.getByRole("button", { name: "App options" }).click();
    await ada.page.getByTestId("app-services").click();
    await list.getByRole("button", { name: `Stop using ${service}` }).click();
    await expect(list.getByText("Not allowed")).toBeVisible();
    await ada.page.reload();
    await expect(allow).toBeVisible();
    expect(tickets.calls).toHaveLength(2);
  } finally {
    if (appId) await admin.post(`/api/v1/apps/${appId}/delete`, { data: {} });
    if (serverId) await admin.delete(`/api/v1/mcp-servers/${serverId}?clearConnections=true`);
    await tickets.stop();
    await admin.dispose();
    await ada.context.close();
    await sam.context.close();
  }
});
