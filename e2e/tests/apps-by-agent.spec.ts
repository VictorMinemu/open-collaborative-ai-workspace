import { expect, test } from "@playwright/test";
import { apiAs, BASE_URL, openAs } from "../support/actors";
import { cellToken, freshPersonalBot } from "../support/bot-tools";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { ADMIN, API_URL, shot } from "./env";

/** ADR-0173: a person talks to their own agent and gets an app that works, then has it changed and filled the same way. */

const page = `<style>li { padding: 8px 0 }</style>
<h1>Trucks</h1>
<ul id="list"></ul>
<p id="empty" hidden>No trucks yet.</p>
<script>
  ocw.db.watch("trucks", { sort: ["plate"] }, (rows) => {
    document.getElementById("empty").hidden = rows.length > 0;
    document.getElementById("list").replaceChildren(...rows.map((row) => {
      const item = document.createElement("li");
      item.textContent = row.plate + " · " + row.km + " km";
      return item;
    }));
  });
</script>`;

test("the agent makes, changes and fills an app the person opens from the chat", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const admin = await apiAs(ADMIN);
  const { user } = await (await admin.get("/api/v1/me")).json();
  const bot = await freshPersonalBot(ADMIN, user.id);
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token, autoAck: true, autoReply: true });
  await cell.start();
  const { context, page: tab } = await openAs(browser, ADMIN, info.project.name);
  tab.setDefaultTimeout(20_000);
  const chat = `${BASE_URL}/agent/${bot.id}/c/${bot.dmId}`;
  try {
    const ask = async (text: string, tool: string, call: Record<string, unknown>) => {
      const done = cell.doneReports.length;
      const sent = cell.appRequests.length;
      const box = tab.getByTestId("composer");
      await box.fill(`${text} [[call ${tool} ${JSON.stringify(call)}]]`);
      await box.press("Enter");
      await expect.poll(() => cell.doneReports.length, { timeout: 30_000 }).toBeGreaterThan(done);
      return cell.appRequests[sent]?.reply;
    };
    await tab.goto(chat);

    // A mistake comes back as sentences the agent can act on; nothing is saved.
    const draft = {
      action: "create",
      name: "Trucks",
      icon: "🚚",
      description: "Kilometres of each truck.",
      collections: [
        {
          key: "trucks",
          label: "Trucks",
          fields: [
            { key: "plate", label: "Plate", type: "text", required: true },
            { key: "km", label: "Kilometres", type: "number", required: true },
          ],
        },
      ],
      html: page,
    };
    const wrong = await ask("Make me an app for our trucks", "ocw_apps", {
      ...draft,
      html: page.replace("ocw.db.watch(", "ocw.db.watch(("),
    });
    expect(wrong).toMatchObject({ ok: false });
    expect(wrong?.text).toMatch(/line \d+/i);

    const made = await ask("Try again", "ocw_apps", draft);
    expect(made, made?.text).toMatchObject({ ok: true });
    const appId = /appId ([0-9a-f-]{36})/.exec(made?.text ?? "")?.[1];
    const added = await ask("Add the first two", "ocw_app_data", {
      action: "add",
      appId,
      collection: "trucks",
      rows: [
        { plate: "4821 KLM", km: 182400 },
        { plate: "1093 BCD", km: 96150 },
      ],
    });
    expect(added, added?.text).toMatchObject({ ok: true });

    // The link in the chat opens it.
    const link = tab.locator(`a[href$="/mini-apps/${appId}"]`).last();
    await expect(link).toBeVisible();
    await shot(tab, `36-agent-chat-${info.project.name}`);
    await link.click();
    await expect(tab).toHaveURL(`${BASE_URL}/mini-apps/${appId}`);
    expect(context.pages()).toHaveLength(1);
    const app = tab.getByTestId("app-frame").contentFrame();
    await expect(app.getByRole("listitem")).toHaveText(["1093 BCD · 96150 km", "4821 KLM · 182400 km"]);
    await shot(tab, `36-agent-app-${info.project.name}`);

    // "Change it" goes back to the same agent with the request started, and the app keeps its rows.
    await tab.getByRole("button", { name: "Change it" }).click();
    await expect(tab.getByTestId("composer")).toHaveValue(/In my mini app “Trucks”, $/);
    const changed = await ask("In my mini app “Trucks”, call it Fleet", "ocw_apps", {
      action: "change",
      appId,
      edits: [{ find: "<h1>Trucks</h1>", replace: "<h1>Fleet</h1>" }],
      note: "New title",
    });
    expect(changed, changed?.text).toMatchObject({ ok: true });
    await tab.goto(`${BASE_URL}/mini-apps/${appId}`);
    await expect(app.getByRole("heading", { name: "Fleet" })).toBeVisible();
    await expect(app.getByRole("listitem")).toHaveCount(2);
    await tab.getByRole("button", { name: "App options" }).click();
    await tab.getByRole("menuitem", { name: "Versions…" }).click();
    await expect(tab.getByText(/'s agent/).first()).toBeVisible();
    await admin.post(`/api/v1/apps/${appId}/delete`, { data: {} });
  } finally {
    await context.close();
    await cell.stop();
    await admin.dispose();
  }
});
