import { once } from "node:events";
import { readFileSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ATTACKS, attacker, staysOnPage } from "../../../e2e/support/app-attacks";
import { hardenedApplication } from "./support/hardened-application";
import { installedPath, installedSignIn } from "./support/workspace-application";

/**
 * A mini app (ADR-0173) in the installed app: it opens, saves and reads its rows and photos, follows a change somebody
 * makes elsewhere, and has no way out of its frame. The document has no network of its own, so the page, the data and the
 * files all pass through the main process. Real API, PostgreSQL and object storage.
 */

type Json = Record<string, unknown>;
interface Client {
  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}
const guide = new URL("../../api/src/modules/apps/guide/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, guide), "utf8");

const PICTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR42mOQ9buBFTEMLQkAXtlQwUhymhkAAAAASUVORK5CYII=",
  "base64",
);

test("a mini app opens, keeps its rows and cannot reach anything outside", async () => {
  test.setTimeout(300_000);
  const {
    startTestStack,
  }: { startTestStack(opts: { env: Json }): Promise<{ baseUrl: string; stop(): Promise<void> }> } =
    await import(new URL("../../api/src/testing.ts", import.meta.url).href);
  const { setupAdmin }: { setupAdmin(stack: { baseUrl: string }, who: Json): Promise<{ client: Client }> } =
    await import(new URL("../../api/src/testing-dictation.ts", import.meta.url).href);
  const {
    startTestStorage,
  }: { startTestStorage(): Promise<{ env: Record<string, string>; stop(): Promise<void> }> } = await import(
    new URL("../../api/src/testing-storage.ts", import.meta.url).href
  );
  const storage = await startTestStorage();
  const host = "127.0.0.1";
  const sockets = new Set<Socket>();
  let port = 0;
  // The address the API announces is known before it starts.
  const relay = createServer((client) => {
    const upstream = connect({ host, port });
    const release = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once("error", release);
      socket.once("close", release);
    }
    client.pipe(upstream).pipe(client);
  });
  let arrived = 0;
  const outside = createServer((socket) => {
    arrived++;
    socket.on("error", () => {});
    socket.end();
  });
  for (const server of [relay, outside]) {
    server.listen({ host, port: 0, exclusive: true });
    await once(server, "listening");
  }
  const at = (server: typeof relay) => `http://${host}:${(server.address() as AddressInfo).port}`;
  const api = at(relay);
  const stack = await startTestStack({ env: { ...storage.env, OCW_PUBLIC_API_URL: api } });
  try {
    port = Number(new URL(stack.baseUrl).port);
    const email = "noa.vale@example.test";
    const { client } = await setupAdmin(stack, { name: "Noa Vale", email, orgName: "Fictional Works" });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await client.request(method, `/api/v1/apps${path}`, body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as Json;
    };
    const { appId } = await call("POST", "", {
      ...JSON.parse(read("example.json")),
      html: read("example.html"),
    });
    const { page, close } = await hardenedApplication(api);
    const shot = async (name: string) => {
      const dir = process.env.OCW_APPS_SHOTS;
      if (dir) await page.screenshot({ path: join(dir, `36-installed-${name}.png`) });
    };
    try {
      await installedSignIn(page, { email, password: "correct-horse-battery" });
      await installedPath(page, "/mini-apps");
      await page.getByRole("link", { name: /Issues/ }).click();
      const app = page.getByTestId("app-frame").contentFrame();
      await app.getByRole("button", { name: "New issue" }).click({ timeout: 20_000 });
      await app.getByLabel("Title").fill("The export button does nothing");
      await app.getByLabel("Priority").selectOption("High");
      await app.getByRole("button", { name: "Save" }).click();
      await expect(app.locator(".issue strong")).toHaveText(["The export button does nothing"]);
      await shot("app");

      // A photo goes in and comes back as a picture.
      await app.locator(".issue").click();
      await app
        .getByLabel("Screenshots")
        .setInputFiles([{ name: "button.png", mimeType: "image/png", buffer: PICTURE }]);
      await app.getByRole("button", { name: "Save" }).click();
      await expect(app.getByText("📎 1")).toBeVisible();
      await app.locator(".issue").click();
      const thumb = app.getByRole("img", { name: "button.png" });
      await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
      await shot("photo");
      await app.getByRole("button", { name: "Cancel" }).click();
      // What is added elsewhere appears by itself.
      await call("POST", `/${appId}/rows`, {
        collection: "issues",
        values: { title: "Written elsewhere", kind: "Bug", priority: "Low", status: "Open" },
      });
      await expect(app.getByText("Written elsewhere")).toBeVisible({ timeout: 10_000 });
      // And sharing is there.
      await page.getByRole("button", { name: "Share" }).click();
      const dialog = page.getByTestId("app-share-dialog");
      await dialog.getByRole("button", { name: "Share" }).click();
      await expect(dialog.getByLabel("What Everyone in the company can do")).toHaveText("Can use");
      await shot("share");
      await dialog.getByRole("button", { name: "Done" }).click();

      const { appId: hostile } = await call("POST", "", attacker(`${at(outside)}/x`));
      let { row } = (await call("POST", `/${hostile}/rows`, {
        collection: "turn",
        values: { name: "none" },
      })) as { row: { id: string; version: number } };
      const leaks: string[] = [];
      for (const name of Object.keys(ATTACKS)) {
        ({ row } = (await call("PATCH", `/${hostile}/rows/${row.id}`, {
          version: row.version,
          values: { name },
        })) as { row: typeof row });
        await installedPath(page, "/mini-apps");
        await expect(page.getByTestId("app-frame")).toHaveCount(0);
        arrived = 0;
        await installedPath(page, `/mini-apps/${hostile}`);
        const frame = page.getByTestId("app-frame");
        await expect(frame).toBeVisible();
        if (staysOnPage(name)) await expect(frame.contentFrame().locator("#ran"), name).toContainText(name);
        await page.waitForTimeout(700);
        if (arrived) leaks.push(`${name}: ${arrived}`);
        expect(page.url(), name).toBe("ocw-app://workspace/login");
      }
      expect(leaks).toEqual([]);
      // Still the same signed-in app after all of it.
      await installedPath(page, `/mini-apps/${appId}`);
      await expect(page.getByTestId("app-frame").contentFrame().locator(".issue")).toHaveCount(2);
    } finally {
      await close();
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const server of [relay, outside]) server.close();
    await stack.stop();
    await storage.stop();
  }
});
