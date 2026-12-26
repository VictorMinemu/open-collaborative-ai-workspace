import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  installedSignIn,
  installedSignOut,
  packageMode,
  workspaceApplication,
} from "./support/workspace-application";

// ADR-0133: the installed sign-in survives a quit and relaunch, and a sign-out still ends it.
// Load the API fixture only inside this protected test. Keep the server's Node-only type graph separate.
interface LocalFixture {
  startTestStack(opts: {
    env: { OCW_PUBLIC_API_URL: string };
  }): Promise<{ baseUrl: string; built: { app: { server: Server } }; stop(): Promise<void> }>;
  TEST_SETUP_TOKEN: string;
  WEB_ORIGIN: string;
}
type Launched = Awaited<ReturnType<typeof workspaceApplication>>;

// No addresses, credentials, cookies or response bodies go into the proof. Only numbered stages.
const stage = { value: 1 };
test("the installed sign-in survives a relaunch and a sign-out ends it", async () => {
  // Three packaged launches of one profile, each with its runtime start and stop.
  test.setTimeout(300_000);
  try {
    await exercise();
  } catch {
    const base = process.env.OCW_PACKAGE_TEST_ROOT;
    if (base) {
      try {
        writeFileSync(
          join(base, "workspace-status.json"),
          JSON.stringify([92, stage.value, ...Array(25).fill(0)]),
          {
            flag: "wx",
            mode: 0o600,
          },
        );
      } catch {
        /* Never return fixture errors or paths to the reporter. */
      }
    }
    throw new Error();
  }
});

async function exercise() {
  if (!process.env.OCW_PACKAGE_TEST_ROOT) throw new Error("A protected directory package is required");
  if (packageMode() !== "ordinary") throw new Error("The relaunch proof needs the ordinary package");
  const fixture = new URL("../../api/src/testing.ts", import.meta.url).href;
  const { startTestStack, TEST_SETUP_TOKEN, WEB_ORIGIN }: LocalFixture = await import(fixture);
  // Reserve the advertised loopback origin first. This TCP relay cannot select a destination from client data
  // and never parses or stores a request.
  const sockets = new Set<Socket>();
  let apiPort = 0;
  let stopped = false;
  const host = "127.0.0.1";
  const relay = createServer((client) => {
    if (!apiPort || stopped || sockets.size >= 32) {
      client.destroy();
      return;
    }
    const upstream = connect({ host, port: apiPort });
    const release = () => {
      sockets.delete(upstream);
      sockets.delete(client);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [upstream, client]) {
      sockets.add(socket);
      socket.once("error", release);
      socket.once("close", release);
    }
    client.pipe(upstream).pipe(client);
  });
  let stack: Awaited<ReturnType<typeof startTestStack>> | undefined;
  let launched: Launched | undefined;
  let kept: string | undefined;
  try {
    relay.listen({ host, port: 0, exclusive: true });
    await once(relay, "listening");
    relay.on("error", () => {
      stopped = true;
    });
    const address = relay.address();
    if (!address || typeof address === "string" || address.address !== host || !address.port)
      throw new Error();
    const api = `http://${host}:${address.port}`;
    stack = await startTestStack({ env: { OCW_PUBLIC_API_URL: api } });
    const user = { email: "member@example.test", password: randomUUID() };
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(stack.baseUrl))
      throw new Error("Expected a local fixture");
    apiPort = Number(new URL(stack.baseUrl).port);
    if (!apiPort || apiPort === address.port) throw new Error();
    const setup = await fetch(`${stack.baseUrl}/api/v1/setup`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WEB_ORIGIN },
      redirect: "error",
      body: JSON.stringify({ name: "Member", orgName: "Workspace", ...user, token: TEST_SETUP_TOKEN }),
    });
    await setup.body?.cancel();
    expect(setup.status).toBe(200);
    // The session value stays in this process's memory only, to prove it never reaches the disk in the clear.
    let token: string | undefined;
    stack.built.app.server.prependListener("request", (req, res) => {
      if (req.url !== "/api/auth/sign-in/email") return;
      res.once("finish", () => {
        for (const header of [res.getHeader("set-cookie")].flat()) {
          if (typeof header !== "string") continue;
          const match = /^(?:__Secure-)?ocw\.session_token=([^;]+)/.exec(header);
          if (match?.[1]) token = match[1];
        }
      });
    });

    // Launch 1: sign in, then quit with the profile kept.
    stage.value = 2;
    launched = await workspaceApplication("ordinary", api, undefined, { keep: true });
    const { base, profile, server } = launched;
    kept = base;
    const sealed = await launched.application.evaluate(
      ({ safeStorage }) =>
        safeStorage.isEncryptionAvailable() &&
        (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
    );
    await installedSignIn(launched.page, user);
    stage.value = 3;
    expect(token).toBeTruthy();
    const file = join(profile, "workspace-session.json");
    if (sealed) {
      await expect.poll(() => existsSync(file), { timeout: 15000 }).toBe(true);
      const bytes = readFileSync(file).toString("latin1");
      // Neither the cookie's wire form nor its decoded form may appear in the stored bytes.
      for (const form of new Set([token!, decodeURIComponent(token!)]))
        expect(bytes.includes(form)).toBe(false);
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    } else {
      expect(existsSync(file)).toBe(false);
    }
    await launched.close();
    launched = undefined;

    // Launch 2: the same profile opens the workspace signed in.
    stage.value = 4;
    launched = await workspaceApplication("ordinary", api, undefined, {
      keep: sealed,
      reuse: { base, server },
    });
    const { page, application } = launched;
    const form = page.getByTestId("login-form");
    if (!sealed) {
      // No real keyring (for example Linux basic_text): nothing was stored, so the sign-in page is expected.
      await expect(form).toBeVisible({ timeout: 20000 });
      stage.value = 8;
      return;
    }
    await expect(page.getByTestId("installed-session")).toBeVisible({ timeout: 20000 });
    expect(await form.isVisible()).toBe(false);
    stage.value = 5;
    expect(await page.evaluate(() => document.cookie === "")).toBe(true);
    const clean = await application.evaluate(async ({ BrowserWindow, session }) => {
      const contents = BrowserWindow.getAllWindows()[0]?.webContents;
      if (!contents || contents.session === session.defaultSession || contents.session.isPersistent())
        return false;
      return (
        (await contents.session.cookies.get({})).length === 0 &&
        (await session.defaultSession.cookies.get({})).length === 0
      );
    });
    expect(clean).toBe(true);
    stage.value = 6;
    await installedSignOut(page);
    await expect.poll(() => existsSync(file), { timeout: 15000 }).toBe(false);
    await launched.close();
    launched = undefined;

    // Launch 3: after the sign-out the same profile shows the sign-in page.
    stage.value = 7;
    launched = await workspaceApplication("ordinary", api, undefined, { reuse: { base, server } });
    await expect(launched.page.getByTestId("login-form")).toBeVisible({ timeout: 20000 });
    expect(await launched.page.getByTestId("installed-session").isVisible()).toBe(false);
    stage.value = 8;
  } finally {
    try {
      await launched?.close();
    } finally {
      // A failed run never leaves its kept profile (and its sealed test session) behind.
      if (kept && existsSync(kept) && realpathSync(kept) === kept)
        rmSync(kept, { recursive: true, force: true });
      apiPort = 0;
      for (const socket of sockets) socket.destroy();
      if (relay.listening) await new Promise<void>((resolve) => relay.close(() => resolve()));
      await stack?.stop();
    }
  }
}
