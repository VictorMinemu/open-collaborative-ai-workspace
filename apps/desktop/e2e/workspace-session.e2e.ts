import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  ChannelList,
  Id,
  IssueWorkHostGrant,
  MeResponse,
  MessagePage,
  ProjectList,
  WorkHostGrant,
  WorkHostGrantList,
  WS_AUTH_PROTOCOL_PREFIX,
  WS_PROTOCOL,
} from "@ocw/contracts";
import { expect, type Page, test } from "@playwright/test";
import { viewerProbe } from "./support/preview-probe";
import { packageMode, workspaceApplication } from "./support/workspace-application";

interface Client {
  request(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> | null }>;
}
interface Fixture {
  startTestStack(opts: {
    env: { OCW_PUBLIC_API_URL: string; OCW_MODEL_PROVIDER: "mock" };
  }): Promise<{ baseUrl: string; built: { app: { server: Server } }; stop(): Promise<void> }>;
  TestClient: new (api: string) => Client;
  TEST_SETUP_TOKEN: string;
  WEB_ORIGIN: string;
}
interface Device {
  send(frame: Record<string, unknown>): void;
  next(pred: (frame: { type: string }) => boolean): Promise<unknown>;
  command(kind: string, id: string): Promise<{ id: string }>;
  ack(id: string): void;
  event(id: string, frame: Record<string, unknown>): void;
  close(): Promise<void>;
}

const origin = "ocw-app://workspace";
const stage = {
  step: 1,
  http: 0,
  issued: 0,
  upgrades: 0,
  connected: 0,
  denied: 0,
  controls: 0,
  sends: 0,
  failures: 0,
  foreign: 0,
  signIns: 0,
  device: 0,
  agent: 0,
  channel: 0,
  focus: 0,
  history: 0,
  owner: 0,
  composer: 0,
  session: 0,
  app: 0,
  errors: 0,
  documents: 0,
  revoked: 0,
  private: 0,
  closed: 0,
  overlap: 0,
  finished: 0,
};
async function checked(client: Client, method: string, path: string, body?: unknown) {
  const result = await client.request(method, `/api/v1/${path}`, body);
  stage.http = result.status;
  if (result.status < 200 || result.status >= 300) throw new Error();
  return result.body ?? {};
}

test("one viewer keeps project controls, a private channel and agent history across a reconnect", async () => {
  const base = process.env.OCW_PACKAGE_TEST_ROOT;
  if (!base) throw new Error();
  try {
    await exercise();
  } catch {
    try {
      writeFileSync(
        join(base, "workspace-status.json"),
        JSON.stringify(Object.values(stage).map((n) => Math.max(0, Math.min(n, 999)))),
        { flag: "wx", mode: 0o600 },
      );
    } catch {
      /* Never emit a fixture or path error. */
    }
    throw new Error();
  }
});

async function exercise() {
  const fixture = new URL("../../api/src/testing.ts", import.meta.url).href;
  const deviceFixture = new URL("../../api/src/testing-device.ts", import.meta.url).href;
  const { TestClient, startTestStack, TEST_SETUP_TOKEN, WEB_ORIGIN }: Fixture = await import(fixture);
  const {
    FakeDevice,
    pairTestDevice,
  }: {
    FakeDevice: { connect(baseUrl: string, token: string): Promise<Device> };
    pairTestDevice(
      stack: Awaited<ReturnType<Fixture["startTestStack"]>>,
      owner: Client,
      name: string,
    ): Promise<{ deviceId: string; token: string }>;
  } = await import(deviceFixture);
  // The test server allocates its own random port after signing is configured.
  // Reserve the advertised loopback origin first. This TCP relay cannot select a
  // destination from client data and never parses or stores a request.
  const sockets = new Set<Socket>();
  let apiPort = 0;
  let stopped = false;
  const host = "127.0.0.1";
  const relay = createServer((client) => {
    if (!apiPort || stopped || sockets.size >= 64) {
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
  let device: Device | undefined;
  let stack: Awaited<ReturnType<typeof startTestStack>> | undefined;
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
    stack = await startTestStack({ env: { OCW_PUBLIC_API_URL: api, OCW_MODEL_PROVIDER: "mock" } });
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(stack.baseUrl)) throw new Error();
    apiPort = Number(new URL(stack.baseUrl).port);
    if (!apiPort || apiPort === address.port) throw new Error();
    stage.step = 2;
    const admin = new TestClient(stack.baseUrl);
    await checked(admin, "POST", "setup", {
      name: "Workspace administrator",
      orgName: "Workspace",
      email: "admin@example.test",
      password: randomUUID(),
      token: TEST_SETUP_TOKEN,
    });
    const join = async (email: string, name: string) => {
      const invite = await checked(admin, "POST", "invitations", { email, role: "developer" });
      const password = randomUUID();
      const client = new TestClient(stack!.baseUrl);
      const profile = MeResponse.parse(
        await checked(client, "POST", `invitations/${Id.parse(invite.id)}/accept`, { name, password }),
      );
      return { client, email, password, id: profile.user.id };
    };
    const first = await join("developer@example.test", "Workspace developer");
    const second = await join("second@example.test", "Second member");
    const secondRooms = ChannelList.parse(await checked(second.client, "GET", "channels")).channels;
    const home = secondRooms.find((c) => c.isDefault && c.isMember) ?? secondRooms.find((c) => c.isMember);
    if (!home) throw new Error();
    stage.step = 3;
    const room = Id.parse(
      (await checked(admin, "POST", "channels", { name: "members-only", visibility: "private" })).id,
    );
    const members = `channels/${room}/members`;
    await checked(admin, "POST", members, { kind: "user", id: first.id });
    // A configured synthetic catalog permits creation. No cell or model is connected.
    const own = await checked(first.client, "POST", "agents/personal", {});
    const bot = Id.parse((own.agent as { id: unknown }).id);
    const note = "Review the draft with me";
    const createdChat = await checked(first.client, "POST", `agents/${bot}/chats`, { body: note });
    const chat = Id.parse((createdChat.chat as { id: unknown }).id);
    stage.agent = 1;
    stage.step = 4;
    const dept = Id.parse(
      (await checked(admin, "POST", "units", { name: "Engineering", kind: "department", parentId: null })).id,
    );
    const project = Id.parse(
      (await checked(admin, "POST", "units", { name: "Planning", kind: "project", parentId: dept })).id,
    );
    await checked(admin, "POST", `units/${project}/members`, { userId: first.id });
    const paired = await pairTestDevice(stack, admin, "Test desktop");
    device = await FakeDevice.connect(stack.baseUrl, paired.token);
    device.send({
      type: "projects.sync",
      projects: [{ localId: "workspace", name: "Workspace", gitRemote: null, defaultBranch: "main" }],
    });
    await device.next((f) => f.type === "projects.ack");
    const repo = ProjectList.parse(await checked(admin, "GET", "projects")).projects.find(
      (p) => p.name === "Workspace",
    );
    if (!repo) throw new Error();
    const devicePath = `devices/${Id.parse(paired.deviceId)}`;
    await checked(admin, "PUT", `${devicePath}/grants/user/${first.id}`, { maxMode: "default" });
    await checked(admin, "POST", `work-projects/${project}/repos`, { projectId: repo.id });
    // Device access and the owner's permission to host this project are independent.
    const grants = `${devicePath}/work-host-grants`;
    const { keyGeneration } = WorkHostGrantList.parse(await checked(admin, "GET", grants));
    const request = IssueWorkHostGrant.parse({
      keyGeneration,
      scope: { kind: "project", projectId: repo.id },
      runtime: "claude-code",
      maxMode: "default",
      expectedRevision: 0,
    });
    const grant = WorkHostGrant.parse(await checked(admin, "POST", grants, request));
    expect(grant).toMatchObject({
      deviceId: paired.deviceId,
      keyGeneration,
      scope: request.scope,
      runtime: request.runtime,
      maxMode: request.maxMode,
    });
    stage.device = 1;
    stage.step = 5;
    const session = Id.parse(
      (await checked(first.client, "POST", "work-sessions", { projectId: repo.id, title: "Review activity" }))
        .id,
    );
    const command = await device.command("session.start", session);
    device.ack(command.id);
    device.event(session, {
      type: "session.started",
      runtime: "claude-code",
      runtimeSessionId: `synthetic-${session}`,
      model: "claude-opus-5-5",
      permissionMode: "default",
    });
    device.event(session, { type: "session.state", status: "idle" });
    await expect
      .poll(
        async () =>
          ((await checked(first.client, "GET", `work-sessions/${session}`)).session as { status: string })
            .status,
        { timeout: 15000 },
      )
      .toBe("idle");
    stage.session = 1;
    stage.step = 6;
    const server = stack.built.app.server;
    let cut: () => void = () => {
      throw new Error();
    };
    server.prependListener("upgrade", (req, socket) => {
      const protocols = req.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim()) ?? [];
      if (
        req.url !== "/ws" ||
        req.headers.origin !== origin ||
        !req.headers.cookie ||
        protocols.length !== 2 ||
        !protocols.includes(WS_PROTOCOL) ||
        !protocols.some((p) => p.startsWith(WS_AUTH_PROTOCOL_PREFIX))
      ) {
        stage.foreign = 1;
        return;
      }
      stage.upgrades++;
      stage.connected++;
      if (stage.connected > 1) stage.overlap = 1;
      socket.once("close", () => {
        stage.connected--;
        stage.closed++;
      });
      cut = () => {
        socket.destroy();
      };
    });
    const metadata = viewerProbe(api, packageMode() === "ordinary");
    server.prependListener("request", (req, res) => {
      if (metadata.accepts(req)) {
        res.once("finish", () => {
          if (res.statusCode !== 200) stage.foreign = 1;
        });
        return;
      }
      if (req.headers.origin === WEB_ORIGIN) return;
      if (req.headers.origin !== origin) {
        stage.foreign = 1;
        return;
      }
      res.once("finish", () => {
        if (res.statusCode >= 400) {
          stage.failures++;
          if (res.statusCode === 403 || res.statusCode === 404) stage.denied++;
        }
        if (req.url === "/api/auth/token" && res.statusCode === 200) stage.issued++;
        if (req.url === "/api/auth/sign-in/email" && res.statusCode === 200) stage.signIns++;
        if (req.url === `/api/v1/work-sessions/${session}/controls` && res.statusCode === 200)
          stage.controls++;
        if (
          req.url === `/api/v1/conversations/${room}/messages` &&
          req.method === "POST" &&
          res.statusCode < 300
        )
          stage.sends++;
      });
    });
    const { application, page, close, ordinary } = await workspaceApplication(packageMode(), api);
    stage.app = 1;
    try {
      page.on("request", (req) => {
        if (!req.isNavigationRequest()) return;
        stage.documents++;
        if (req.url() !== `${origin}/login`) stage.foreign = 1;
      });
      page.on("pageerror", () => {
        stage.errors++;
      });
      await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(1360, 880));
      const visible = (id: string) => page.getByTestId(id).filter({ visible: true }).first();
      const shown = async (id: string) =>
        expect.poll(() => visible(id).isVisible(), { timeout: 15000 }).toBe(true);
      const form = visible("login-form");
      const signIn = async ({ email, password }: { email: string; password: string }) => {
        await shown("login-form");
        await form.getByLabel("Email", { exact: true }).fill(email);
        await form.getByLabel("Password", { exact: true }).fill(password);
        await form.getByRole("button", { name: "Sign in", exact: true }).click();
        await shown("installed-session");
      };
      const connected = (count: number) =>
        expect
          .poll(
            async () =>
              stage.upgrades === count &&
              stage.issued === count &&
              stage.connected === 1 &&
              (await page.getByTestId("workspace-status").getAttribute("data-state")) === "open",
            { timeout: 15000 },
          )
          .toBe(true);
      const focused = (page: Page) =>
        page.evaluate(() => !!document.activeElement?.closest("#installed-route"));
      const historyMatches = (href: string) =>
        page.evaluate((path) => window.history.state?.href === path, href);
      const address = `/work-zone/projects/${project}`;
      stage.step = 7;
      await shown("login-form");
      await visible("open-workspace-path").click();
      await visible("workspace-path").fill("/work-zone/projects");
      await visible("workspace-path").press("Enter");
      await expect.poll(() => historyMatches("/login?next=%2Fwork-zone%2Fprojects")).toBe(true);
      await signIn(first);
      await connected(1);
      stage.owner = 1;
      stage.step = 8;
      await shown("projects-index");
      await visible(`project-row-${project}`).click();
      await shown("project-page");
      expect(await historyMatches(address)).toBe(true);
      await visible("project-session-row").getByRole("link").first().click();
      stage.step = 9;
      await shown("session-view");
      await shown("composer-controls");
      await expect.poll(() => stage.controls).toBeGreaterThan(0);
      expect(await historyMatches(`/work-zone/${session}`)).toBe(true);
      expect(await focused(page)).toBe(true);
      stage.focus = 1;
      stage.step = 10;
      await page.evaluate(() => history.back());
      await shown("project-page");
      await page.evaluate(() => history.forward());
      await shown("session-view");
      await page.reload();
      await shown("session-view");
      await connected(2);
      expect(await historyMatches(`/work-zone/${session}`)).toBe(true);
      stage.history = 1;
      stage.step = 11;
      await visible("nav-chat").click();
      const channel = page.locator(`a[href="/chat/${room}"]`).filter({ visible: true }).first();
      await channel.click({ timeout: 15000 });
      await shown("channel-view");
      stage.channel = 1;
      await shown("composer");
      const text = "Please review the project notes";
      await visible("composer").fill(text);
      await visible("composer-send").click();
      const posted = page.getByTestId("message").filter({ hasText: text });
      const attributed = async () => {
        await expect.poll(() => posted.count(), { timeout: 15000 }).toBe(1);
        expect(await posted.getAttribute("data-author-kind")).toBe("user");
        expect((await posted.getByTestId("message-author").textContent()) === "Workspace developer").toBe(
          true,
        );
      };
      await attributed();
      await expect.poll(() => stage.sends).toBe(1);
      stage.composer = 1;
      stage.step = 12;
      await visible("nav-agent").click();
      await shown("agent-section");
      const row = page
        .locator(`[data-testid="agent-chat-row"][data-chat-id="${chat}"] a`)
        .filter({ visible: true })
        .first();
      await row.click({ timeout: 15000 });
      await expect
        .poll(() => page.getByTestId("dm-scroll").getByTestId("message").filter({ hasText: note }).count(), {
          timeout: 15000,
        })
        .toBe(1);
      stage.agent = 2;
      stage.step = 13;
      await visible("nav-chat").click();
      await channel.click({ timeout: 15000 });
      await attributed();
      expect(stage.upgrades).toBe(2);
      cut();
      await connected(3);
      await attributed();
      const messages = `conversations/${room}/messages?limit=50`;
      const saved = MessagePage.parse(await checked(admin, "GET", messages)).messages.filter(
        (m) => m.body === text,
      );
      expect(saved.length === 1 && saved[0]?.author?.id === first.id).toBe(true);
      expect(stage.sends).toBe(1);
      stage.step = 14;
      await checked(admin, "DELETE", `${members}/user/${first.id}`);
      await shown("channel-access-lost");
      expect(await posted.count()).toBe(0);
      stage.revoked = 1;
      await visible("nav-work-zone").click();
      await shown("sidebar-projects");
      await page.evaluate(() => history.back());
      await expect.poll(() => historyMatches(`/chat/${room}`)).toBe(true);
      await expect
        .poll(
          async () =>
            (await page.getByText("This channel doesn't exist", { exact: true }).isVisible()) ||
            (await visible("channel-access-lost").isVisible()),
          { timeout: 15000 },
        )
        .toBe(true);
      expect((await posted.count()) === 0 && !(await visible("channel-view").isVisible())).toBe(true);
      stage.revoked = 2;
      stage.step = 15;
      await checked(first.client, "POST", "me/sessions/revoke-others", {});
      await shown("login-form");
      await expect.poll(() => stage.connected, { timeout: 15000 }).toBe(0);
      expect(await page.getByTestId("installed-session").count()).toBe(0);
      await signIn(second);
      await connected(4);
      await shown("nav-chat");
      stage.owner = 2;
      stage.step = 16;
      // ChatHome replaces /chat with this member's default channel. Return through
      // an old history entry and wait for that authorized destination to settle.
      const homePath = `/chat/${home.id}`;
      await expect.poll(() => historyMatches(homePath)).toBe(true);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            window.addEventListener("popstate", () => resolve(), { once: true });
            window.history.back();
          }),
      );
      await expect.poll(() => historyMatches(homePath)).toBe(true);
      await shown("channel-view");
      expect((await visible("channel-view").getAttribute("data-channel-id")) === home.id).toBe(true);
      expect(await page.evaluate((id) => window.history.state?.viewer?.split(".")[1] === id, second.id)).toBe(
        true,
      );
      expect(await posted.count()).toBe(0);
      expect(await channel.count()).toBe(0);
      expect(await row.count()).toBe(0);
      expect(
        await page.evaluate(
          (native) => document.cookie === "" && !("require" in window) && "ocwDesktop" in window === native,
          ordinary,
        ),
      ).toBe(true);
      const isolated = await application.evaluate(async ({ session, BrowserWindow }) => {
        const renderer = BrowserWindow.getAllWindows()[0]?.webContents.session;
        return (
          !!renderer &&
          renderer !== session.defaultSession &&
          !renderer.isPersistent() &&
          !(await renderer.cookies.get({})).length &&
          !(await session.defaultSession.cookies.get({})).length
        );
      });
      expect(isolated).toBe(true);
      stage.private = 1;
      expect(metadata.seen()).toBe(true);
      expect(page.url() === `${origin}/login` && !stage.foreign && !stage.overlap && !stage.errors).toBe(
        true,
      );
      expect(stage.signIns).toBe(2);
      expect(stage.upgrades).toBe(4);
      stage.finished = 1;
    } finally {
      await close();
    }
  } finally {
    apiPort = 0;
    try {
      for (const socket of sockets) socket.destroy();
      if (relay.listening)
        await new Promise<void>((resolve, reject) =>
          relay.close((error) => (error ? reject(error) : resolve())),
        );
    } finally {
      try {
        await device?.close();
      } finally {
        await stack?.stop();
      }
    }
  }
  if (stopped) throw new Error();
}
