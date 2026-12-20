import { randomUUID } from "node:crypto";
import {
  CreatePersonalBotResponse,
  WORK_SESSION_GRAINS as G,
  Id,
  MeResponse,
  NoticeList,
  ProjectList,
  SavedFile,
  WorkSessionDetail,
} from "@ocw/contracts";
import { type ElectronApplication, expect, type Page } from "@playwright/test";
import { runtimeCommand } from "./support/workspace-application";

type Stack = { baseUrl: string; env: { OCW_PUBLIC_WEB_URL: string; OCW_PUBLIC_API_URL: string } };
interface Client {
  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}
interface Peer {
  send(frame: Record<string, unknown>): void;
  next(match: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>>;
  command(kind: string, id: string): Promise<{ id: string; payload: Record<string, unknown> }>;
  ack(id: string): void;
  event(id: string, event: Record<string, unknown>): void;
  close(): Promise<void>;
}

// Only the OS surface is substituted. The signed device, server fan-out,
// per-viewer HTTP reads, renderer, window roles and navigation are real.
const fixedCopy = [
  ["Task completed", "A task finished in Work Zone."],
  ["Task failed", "A task could not finish in Work Zone."],
  ["Approval required", "A Work Zone session needs a decision."],
  ["You were mentioned", "Someone mentioned you in Work Zone."],
  ["Device offline", "A Work Zone device disconnected."],
];

type Probe = Window & {
  alertProbe: { counts(): number[]; click(index: number): void; focuses(): number };
};
type Primary = Window & {
  ocwDesktop: {
    openChatWindow(id: string): Promise<{ ok: boolean; focused: boolean }>;
    openFileWindow(ref: {
      agentId: string;
      root: "saved";
      ref: string;
    }): Promise<{ ok: boolean; focused: boolean }>;
  };
};
async function observe(page: Page, role: "primary" | "chat" | "file" | "quick") {
  await expect(page.getByTestId("installed-session")).toBeVisible({ timeout: 15000 });
  expect(
    await page.evaluate(
      ({ role, copy }) => {
        const routes = (window as Window & { ocwRoutes?: { initial?: unknown; subscribe?: unknown } })
          .ocwRoutes;
        if (
          location.href !== "ocw-app://workspace/login" ||
          (role === "primary" && !history.state?.viewer) ||
          !("ocwWorkspace" in window)
        )
          return 0;
        // Secondary windows use their frozen initial route, never a primary history entry.
        if (
          role === "primary"
            ? typeof routes?.subscribe !== "function" || routes.initial || !("ocwDesktop" in window)
            : "ocwDesktop" in window ||
              routes?.subscribe ||
              (role === "quick" ? !("ocwQuick" in window) : typeof routes?.initial !== "function")
        )
          return 0;
        const counts = Array<number>(copy.length + 2).fill(0);
        const visible = new Map<number, Popup>();
        class Popup {
          static permission = "granted";
          onclick: (() => void) | null = null;
          onclose: (() => void) | null = null;
          readonly index: number;
          constructor(title: string, options: NotificationOptions) {
            const index = copy.findIndex(([heading, body]) => heading === title && body === options.body);
            this.index = index < 0 || !options.tag ? copy.length : index;
            counts[this.index] = (counts[this.index] ?? 0) + 1;
            visible.set(this.index, this);
          }
          close() {
            if (visible.get(this.index) !== this) return;
            visible.delete(this.index);
            counts[copy.length + 1] = (counts[copy.length + 1] ?? 0) + 1;
            this.onclose?.();
          }
        }
        let focused = 0;
        const focus = window.focus.bind(window);
        window.focus = () => {
          focused++;
          focus();
        };
        Object.defineProperty(window, "Notification", { configurable: true, value: Popup });
        Object.defineProperty(window, "alertProbe", {
          configurable: true,
          value: {
            counts: () => counts.slice(),
            focuses: () => focused,
            click: (index: number) => visible.get(index)?.onclick?.(),
          },
        });
        return 1;
      },
      { role, copy: fixedCopy },
    ),
  ).toBe(1);
}
function totals(page: Page) {
  return page.evaluate(() => (window as unknown as Probe).alertProbe.counts());
}
async function call(client: Client, method: string, path: string, body?: unknown) {
  const result = await client.request(method, path, body);
  expect(result.status).toBe(200);
  return result.body;
}
const idOf = (value: unknown) => Id.parse((value as { id?: unknown })?.id);
const session = (id: string) => `/api/v1/work-sessions/${id}`;
async function barrier(peer: Peer) {
  const requestId = randomUUID();
  peer.send({ type: "drain", requestId });
  const reply = await peer.next((frame) => frame.type === "drain.ack" || frame.type === "error");
  expect(reply.type === "drain.ack" && reply.requestId === requestId).toBe(true);
}

async function participants(stack: Stack, login: { email: string; password: string }) {
  // As in the smoke stack, resolve the API test fixture only at test runtime.
  const clientSource = new URL("../../api/src/testing.ts", import.meta.url).href;
  const { TestClient }: { TestClient: new (base: string, origin: string) => Client } = await import(
    clientSource
  );
  const create = () => new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
  const owner = create();
  await call(owner, "POST", "/api/auth/sign-in/email", login);
  const { user } = MeResponse.parse(await call(owner, "GET", "/api/v1/me"));
  const invite = async (name: string) => {
    const id = idOf(
      await call(owner, "POST", "/api/v1/invitations", {
        email: `${randomUUID()}@example.test`,
        role: "developer",
      }),
    );
    const client = create();
    await call(client, "POST", `/api/v1/invitations/${id}/accept`, { name, password: randomUUID() });
    const { user } = MeResponse.parse(await call(client, "GET", "/api/v1/me"));
    return { client, id: user.id };
  };
  const controller = await invite("Coordinator");
  const follower = await invite("Observer");
  const parentId = idOf(
    await call(owner, "POST", "/api/v1/units", {
      kind: "department",
      name: "Workspace",
      parentId: null,
    }),
  );
  const unit = idOf(await call(owner, "POST", "/api/v1/work-projects", { name: "Session alerts", parentId }));
  for (const member of [controller, follower])
    await call(owner, "POST", `/api/v1/units/${unit}/members`, { userId: member.id, role: "member" });
  async function allow(subjectId: string, actions: string[]) {
    for (const permission of actions)
      await call(owner, "POST", "/api/v1/permission-rules", {
        subjectKind: "user",
        subjectId,
        permission,
        effect: "allow",
        scopeUnitId: unit,
      });
  }
  await allow(user.id, [G.PROMPT, G.QUEUE, G.APPROVE, G.FULL_CONTROL, G.COMMENT]);
  await allow(controller.id, [G.PROMPT, G.QUEUE, G.COMMENT]);
  return { owner, userId: user.id, unit, controller, follower };
}
type People = Awaited<ReturnType<typeof participants>>;

async function signedPeer(stack: Stack, owner: Client) {
  const deviceSource = new URL("../../api/src/testing-device.ts", import.meta.url).href;
  const {
    pairTestDevice,
    FakeDevice,
  }: {
    pairTestDevice(stack: Stack, owner: Client, name: string): Promise<{ token: string }>;
    FakeDevice: { connect(url: string, handle: string): Promise<Peer> };
  } = await import(deviceSource);
  const { token } = await pairTestDevice(stack, owner, "Test workstation");
  return FakeDevice.connect(stack.baseUrl, token);
}

async function sessions({ owner, unit, controller, follower }: People, device: Peer) {
  // Two sessions will finish. Keep a separate live pair on the same device
  // for the disconnect episode. A device cannot reopen a terminal session.
  const names = ["First alerts folder", "Second alerts folder", "Live project A", "Live project B"];
  device.send({
    type: "projects.sync",
    projects: names.map((name) => ({
      localId: `lp_${randomUUID()}`,
      name,
      gitRemote: null,
      defaultBranch: "main",
    })),
  });
  await device.next((frame) => frame.type === "projects.ack");
  const { projects } = ProjectList.parse(await call(owner, "GET", "/api/v1/projects"));
  const start = async (name: string) => {
    const projectId = Id.parse(projects.find((project) => project.name === name)?.id);
    await call(owner, "POST", `/api/v1/work-projects/${unit}/repos`, { projectId });
    const id = idOf(
      await call(owner, "POST", "/api/v1/work-sessions", {
        projectId,
        visibility: { kind: "project" },
        title: "Synthetic work",
      }),
    );
    const command = await device.command("session.start", id);
    device.ack(command.id);
    device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
    device.event(id, { type: "session.state", status: "idle" });
    await barrier(device);
    await call(owner, "PUT", `${session(id)}/participants/${follower.id}/template`, {
      template: "viewer",
      expectedRevision: 0,
    });
    for (const client of [owner, follower.client]) await call(client, "PUT", `${session(id)}/follow`);
    const detail = async (who: Client) => WorkSessionDetail.parse(await call(who, "GET", session(id)));
    expect((await detail(controller.client)).viewerCan).toContain(G.PROMPT);
    const viewer = await detail(follower.client);
    expect(viewer.following).toBe(true);
    expect(viewer.viewerCan).not.toContain(G.APPROVE);
    expect((await detail(owner)).viewerCan).toContain(G.APPROVE);
    return id;
  };
  return {
    first: await start(names[0]!),
    second: await start(names[1]!),
    live: [await start(names[2]!), await start(names[3]!)],
  };
}

async function windows(application: ElectronApplication, main: Page, owner: Client, children: Page[]) {
  const personal = CreatePersonalBotResponse.parse(await call(owner, "POST", "/api/v1/agents/personal", {}));
  const note = SavedFile.parse(
    await call(owner, "POST", "/api/v1/me/saved-files", {
      kind: "new",
      name: "Review.txt",
      folder: "",
      content: "Read only",
    }),
  );
  const open = async (role: "chat" | "file" | "quick", action: () => Promise<boolean>) => {
    const [page, ok] = await Promise.all([application.waitForEvent("window", { timeout: 15000 }), action()]);
    children.push(page);
    expect(ok).toBe(true);
    await observe(page, role);
    await expect(
      page.getByTestId(role === "quick" ? "quick-chat" : role === "chat" ? "agent-window" : "file-window"),
    ).toBeVisible({ timeout: 15000 });
  };
  await open("chat", () =>
    main.evaluate(
      async (id) => (await (window as unknown as Primary).ocwDesktop.openChatWindow(id)).ok,
      personal.dmId,
    ),
  );
  await open("file", () =>
    main.evaluate(async (ref) => (await (window as unknown as Primary).ocwDesktop.openFileWindow(ref)).ok, {
      agentId: personal.agent.id,
      root: "saved" as const,
      ref: note.id,
    }),
  );
  await open("quick", () => runtimeCommand(application, "Quick chat", true));
}

/** Count only fixed strings and never persist a notice, path or viewer identifier. */
export interface CoordinationFixture {
  main: Page;
  children: readonly Page[];
  owner: Client;
  userId: string;
  unit: string;
  id: string;
  device: Peer;
  barrier: typeof barrier;
}
export async function checkWorkZoneAlerts(
  application: ElectronApplication,
  main: Page,
  stack: Stack,
  login: { email: string; password: string },
  coordinate: (fixture: CoordinationFixture) => Promise<void>,
) {
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(stack?.baseUrl) ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(stack.env.OCW_PUBLIC_API_URL) ||
    stack.env.OCW_PUBLIC_WEB_URL !== "http://127.0.0.1:3999" ||
    login.email !== "desktop@example.test"
  )
    throw Error("The signed-in isolated smoke profile is required");
  const children: Page[] = [];
  let device: Peer | undefined;
  let step = 1;
  const expectTotals = (counts: number[]) =>
    expect.poll(() => totals(main), { timeout: 20000 }).toEqual(counts);
  try {
    await observe(main, "primary");
    step = 2;
    const people = await participants(stack, login);
    const { owner, userId, controller, follower } = people;
    step = 3;
    await windows(application, main, owner, children);
    step = 4;
    device = await signedPeer(stack, owner);
    step = 5;
    const { first, second, live } = await sessions(people, device);
    await expectTotals([0, 0, 0, 0, 0, 0, 0]);
    step = 6;
    const comment = { operationId: randomUUID(), text: "Synthetic update", mentionUserIds: [userId] };
    for (let attempt = 0; attempt < 2; attempt++)
      await call(controller.client, "POST", `${session(first)}/comments`, comment);
    await expectTotals([0, 0, 0, 1, 0, 0, 0]);

    step = 7;
    await call(owner, "POST", `${session(first)}/prompts`, {
      body: "Synthetic request",
      operationId: randomUUID(),
    });
    const command = await device.command("prompt", first);
    device.ack(command.id);
    const promptId = Id.parse(command.payload.promptId);
    const approvalId = randomUUID();
    device.event(first, { type: "prompt.started", promptId });
    device.event(first, {
      type: "approval.requested",
      approvalId,
      tool: "Edit",
      paths: ["draft.txt"],
      summary: "Review draft",
    });
    await barrier(device);
    await expectTotals([0, 0, 1, 1, 0, 0, 0]);
    const approval = `${session(first)}/approvals/${approvalId}`;
    expect((await follower.client.request("POST", approval, { decision: "once" })).status).toBe(403);
    await call(owner, "POST", approval, { decision: "once" });
    const result = await device.command("approval.resolve", first);
    device.ack(result.id);
    device.event(first, { type: "approval.resolved", approvalId, decision: "once" });
    device.event(first, { type: "prompt.completed", promptId, usage: { inputTokens: 1, outputTokens: 1 } });
    await barrier(device);
    await expectTotals([0, 0, 1, 1, 0, 0, 1]);

    step = 8;
    for (let attempt = 0; attempt < 2; attempt++) {
      device.event(first, { type: "session.state", status: "completed" });
      device.event(second, { type: "session.state", status: "failed" });
    }
    await barrier(device);
    await expectTotals([1, 1, 1, 1, 0, 0, 1]);
    step = 9;
    const states = async () => {
      const result: string[] = [];
      for (const id of [first, second, ...live])
        result.push(WorkSessionDetail.parse(await call(owner, "GET", session(id))).session.status);
      return result;
    };
    expect(await states()).toEqual(["completed", "failed", "idle", "idle"]);
    await coordinate({ main, children, owner, userId, unit: people.unit, id: live[0]!, device, barrier });
    await expectTotals([1, 1, 1, 1, 0, 0, 1]);
    await device.close();
    device = undefined;
    await expectTotals([1, 1, 1, 1, 1, 0, 1]);
    const inbox = async (client: Client) =>
      NoticeList.parse(await call(client, "GET", "/api/v1/me/notices")).items;
    const episode = async (client: Client) =>
      (await inbox(client)).filter((item) => item.follow?.event === "device_disconnected");
    const offline = await episode(owner);
    const peer = await episode(follower.client);
    expect([offline.length, peer.length]).toEqual([1, 1]);
    expect(offline[0]!.follow?.sourceId === peer[0]!.follow?.sourceId && offline[0]!.id !== peer[0]!.id).toBe(
      true,
    );
    expect(await states()).toEqual(["completed", "failed", "host_offline", "host_offline"]);

    step = 10;
    for (const child of children) expect(await totals(child)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    const previous = await main.evaluate(() => {
      const probe = (window as unknown as Probe).alertProbe;
      const n = probe.focuses();
      // A second click while the first read is pending has no separate effect.
      probe.click(3);
      probe.click(3);
      return n;
    });
    await expect
      .poll(() => main.evaluate((id) => history.state?.href === `/work-zone/${id}`, first))
      .toBe(true);
    await expectTotals([1, 1, 1, 1, 1, 0, 2]);
    const activated =
      (await main.evaluate(() => (window as unknown as Probe).alertProbe.focuses())) - previous;
    expect(activated).toBe(1);
    for (const child of children) expect(await totals(child)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    console.log(JSON.stringify({ alerts: 5, secondary: 0, windows: 4, sessions: 4, episodes: 1, activated }));
  } catch (error) {
    // Only emit numeric coordinates. The Playwright error may include private application state.
    if (error instanceof Error && /^Desktop coordination check \d+ failed \(\d+\)$/.test(error.message))
      throw error;
    const lines =
      error instanceof Error
        ? Array.from((error.stack ?? "").matchAll(/work-zone-alerts\.ts:(\d+):/g), (hit) => hit[1]).slice(
            0,
            3,
          )
        : [];
    const actual = (error as { matcherResult?: { actual?: unknown } } | null)?.matcherResult?.actual;
    const sample = Array.isArray(actual) ? actual : [actual];
    const values =
      sample.length <= 7 && sample.every((n) => Number.isInteger(n) && n >= 0 && n <= 599)
        ? sample.join(",")
        : "";
    throw Error(
      `Work Zone desktop alert check ${step} failed (${children.length}, ${lines.join("/")}, ${values})`,
    );
  } finally {
    await device?.close();
    for (const page of children.reverse()) if (!page.isClosed()) await page.close();
  }
}
