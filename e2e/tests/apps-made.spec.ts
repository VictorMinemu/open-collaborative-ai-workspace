import { readFileSync } from "node:fs";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, openAs } from "../support/actors";
import { ADMIN, shot } from "./env";

/** ADR-0173: an app made by talking, used through the real page and its sealed frame. */

const guide = new URL("../../apps/api/src/modules/apps/guide/", import.meta.url);
const example = () => ({
  ...JSON.parse(readFileSync(new URL("example.json", guide), "utf8")),
  html: readFileSync(new URL("example.html", guide), "utf8"),
});

async function clear(api: APIRequestContext) {
  const { apps } = await (await api.get("/api/v1/apps")).json();
  for (const app of apps)
    if (app.role === "owner") await api.post(`/api/v1/apps/${app.id}/delete`, { data: {} });
}
const make = async (api: APIRequestContext, draft: object) => {
  const res = await api.post("/api/v1/apps", { data: draft });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as { appId: string; versionId: string };
};
const frameOf = (page: Page) => page.getByTestId("app-frame").contentFrame();

test("an app is found, used, changed and taken back from the page", async ({ browser }, info) => {
  test.setTimeout(90_000); // One whole life of an app, step by step.
  const api = await apiAs(ADMIN);
  const phone = info.project.name === "mobile";
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  try {
    await clear(api);
    await page.goto(`${BASE_URL}/mini-apps`);
    await expect(page.getByRole("heading", { name: "Make your first mini app" })).toBeVisible();
    await expect(page.getByText(/viewer|origin/i)).toHaveCount(0);
    await shot(page, `36-apps-empty-${info.project.name}`);

    const { appId } = await make(api, example());
    await make(api, {
      name: "Trucks",
      icon: "🚚",
      description: "Driver, kilometres and next service of each truck.",
      html: "<h1>Trucks</h1>",
      collections: [],
    });
    await page.reload();
    await expect(page.getByRole("list", { name: "Mini apps" }).getByRole("link")).toHaveCount(2);
    await shot(page, `36-apps-list-${info.project.name}`);
    await page.getByRole("link", { name: /Issues/ }).click();
    await expect(page).toHaveURL(new RegExp(`/mini-apps/${appId}$`));

    const app = frameOf(page);
    await expect(app.getByText("Nothing open. Write the first one.")).toBeVisible();
    for (const [title, priority] of [
      ["The export button does nothing on Safari", "High"],
      ['<b>Dark</b> logo & "quotes"', "Low"],
      ["Remember the last filter", "Medium"],
    ] as const) {
      await app.getByRole("button", { name: "New issue" }).click();
      await app.getByLabel("Title").fill(title);
      await app.getByLabel("Priority").selectOption(priority);
      await app.getByLabel("What happens").fill("Steps to see it.");
      await app.getByRole("button", { name: "Save" }).click();
      await expect(app.getByRole("dialog")).toHaveCount(0);
    }
    // The order is the app's own: high, medium, low. People's text stays text.
    await expect(app.locator(".issue strong")).toHaveText([
      "The export button does nothing on Safari",
      "Remember the last filter",
      '<b>Dark</b> logo & "quotes"',
    ]);
    await expect(page.getByText("Saved")).toHaveCount(0);
    await shot(page, `36-app-open-${info.project.name}`);

    await app.getByRole("button", { name: /Remember the last filter/ }).click();
    await app.getByRole("combobox", { name: "Status" }).selectOption("Done");
    await shot(page, `36-app-form-${info.project.name}`);
    await app.getByRole("button", { name: "Save" }).click();
    await expect(app.locator(".issue")).toHaveCount(2);
    await app.getByRole("button", { name: "Done", exact: true }).click();
    await expect(app.locator(".issue strong")).toHaveText(["Remember the last filter"]);

    // Its colours follow the person's.
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, `36-app-dark-${info.project.name}`);
    await page.emulateMedia({ colorScheme: "light" });

    // A new version never takes the page from under the person.
    const draft = example();
    const saved = await api.post(`/api/v1/apps/${appId}/versions`, {
      data: {
        ...draft,
        html: draft.html.replace("<h1>Issues</h1>", "<h1>Team issues</h1>"),
        note: "New title",
      },
    });
    expect(saved.status()).toBe(200);
    await page.reload();
    await expect(frameOf(page).getByRole("heading", { name: "Team issues" })).toBeVisible();
    await page.getByRole("button", { name: "App options" }).click();
    await page.getByRole("menuitem", { name: "Versions…" }).click();
    await expect(page.getByText("New title")).toBeVisible();
    await shot(page, `36-app-versions-${info.project.name}`);
    await page.getByRole("button", { name: "Go back to this" }).click();
    await expect(frameOf(page).getByRole("heading", { name: "Issues", exact: true })).toBeVisible();
    await expect(frameOf(page).locator(".issue")).toHaveCount(2);

    // Someone else's change waits until the person takes it; what they do to the app itself never reloads it.
    await frameOf(page).getByRole("button", { name: "New issue" }).click();
    await frameOf(page).getByLabel("Title").fill("Half written");
    await page.getByRole("button", { name: "App options" }).click();
    await page.getByRole("menuitem", { name: "Name and icon…" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Team issues");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("heading", { name: "Team issues" })).toBeVisible();
    await expect(frameOf(page).getByLabel("Title")).toHaveValue("Half written");
    const { versions } = await (await api.get(`/api/v1/apps/${appId}/versions`)).json();
    await api.post(`/api/v1/apps/${appId}/versions/${versions[1].id}/restore`, { data: {} });
    await expect(page.getByText("There is a newer version of this app.")).toBeVisible({ timeout: 25_000 });
    await expect(frameOf(page).getByLabel("Title")).toHaveValue("Half written");
    await page.getByRole("button", { name: "Update" }).click();
    await expect(frameOf(page).getByRole("heading", { name: "Team issues" })).toBeVisible();

    await page.getByRole("button", { name: "App options" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    await page.getByTestId("app-delete-confirm").click();
    await expect(page.getByRole("link", { name: /Trucks/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /Team issues/ })).toHaveCount(0);
    await page.getByText(/Recently deleted/).click();
    await page
      .getByRole("listitem")
      .filter({ hasText: "Team issues" })
      .getByRole("button", { name: "Bring back" })
      .first()
      .click();
    await expect(page.getByRole("link", { name: /Team issues/ })).toBeVisible();

    if (phone)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(problems).toEqual([]);
  } finally {
    await clear(api);
    await api.dispose();
    await context.close();
  }
});

test("what an app breaks is offered to the agent, and what it opens is asked first", async ({
  browser,
}, info) => {
  const api = await apiAs(ADMIN);
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  try {
    const { appId } = await make(api, {
      name: "Broken",
      html: `<a href="https://example.com/a?b=1">Site</a><button id="b">Break</button><button id="d">Save file</button>
<script>
document.getElementById("b").addEventListener("click", () => { missing.thing(); });
document.getElementById("d").addEventListener("click", () => ocw.download("list.csv", "a;b"));
</script>`,
      collections: [],
    });
    await page.goto(`${BASE_URL}/mini-apps/${appId}`);
    const app = frameOf(page);
    await app.getByRole("link", { name: "Site" }).click();
    await expect(page.getByRole("dialog")).toContainText("Open example.com?");
    await expect(page.getByRole("dialog")).toContainText("https://example.com/a?b=1");
    await page.getByRole("button", { name: "Cancel" }).click();
    await app.getByRole("button", { name: "Save file" }).click();
    const file = page.waitForEvent("download");
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    expect((await file).suggestedFilename()).toBe("list.csv");
    await app.getByRole("button", { name: "Break" }).click();
    await expect(page.getByText("Something in this app is not working.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Ask to fix it" })).toBeVisible();
    await shot(page, `36-app-problem-${info.project.name}`);
    await expect(page).toHaveURL(new RegExp(appId));
  } finally {
    await clear(api);
    await api.dispose();
    await context.close();
  }
});
