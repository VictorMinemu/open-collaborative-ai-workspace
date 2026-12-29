import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { type APIRequestContext, expect, request } from "@playwright/test";
import { folderTextAllowed } from "../../packages/contracts/src/folder-policy";
import { ADMIN, API_URL, SETUP_TOKEN } from "../tests/env";
import { apiAs, BASE_URL, ensureMember } from "./actors";
import { postAs } from "./chat";
import { FakeCellPlugin } from "./fake-cell-plugin";
import { endInterview } from "./interview-seed";

const run = randomUUID().slice(0, 8);
let initialized = false;
function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing disposable folder fixture setting: " + name);
  return value;
}
export function assertFolderStack() {
  const env = required("OCW_E2E_ENV_FILE");
  if (!isAbsolute(env) || !lstatSync(env).isFile() || lstatSync(env).mode & 0o077)
    throw new Error("A private generated env file is required");
  const rel = relative(realpathSync(tmpdir()), realpathSync(env));
  // A caller may keep its env and TMPDIR in sibling directories under the system temporary root.
  if (
    rel.startsWith(".." + sep) &&
    ![/^\/(?:private\/)?tmp\//, /^\/(?:private\/)?var\/folders\//].some((re) => re.test(realpathSync(env)))
  )
    throw new Error("Use a temporary folder fixture");
  const project = required("COMPOSE_PROJECT_NAME"),
    storage = required("OCW_E2E_STORAGE_PROJECT");
  if (!/^ocw-folders-[a-z0-9-]{6,}$/.test(project) || storage !== project + "-storage")
    throw new Error("Dedicated Compose projects are required");
  for (const [origin, port] of [
    [BASE_URL, "OCW_E2E_WEB_PORT"],
    [API_URL, "OCW_E2E_API_PORT"],
  ] as const) {
    const url = new URL(origin);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.port !== required(port) ||
      !/^63\d\d$/.test(url.port)
    )
      throw new Error("Use this run's loopback service");
  }
  for (const key of ["DATABASE_URL", "MIGRATE_SUPERUSER_URL", "AUTH_DATABASE_URL", "MIGRATOR_DATABASE_URL"]) {
    const url = new URL(required(key));
    if (
      url.pathname !== "/ocw_e2e" ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.port !== "6302"
    )
      throw new Error("Unexpected local database");
  }
  if (
    !SETUP_TOKEN ||
    !process.env.OCW_SETUP_TOKEN ||
    !process.env.OCW_CELL_TOKEN ||
    process.env.OCW_MODEL_PROVIDER !== "mock"
  )
    throw new Error("Fresh synthetic authentication and fake model required");
}

export async function folderTestUsers() {
  assertFolderStack();
  if (!initialized) {
    const setup = await request.newContext({ baseURL: API_URL, extraHTTPHeaders: { origin: BASE_URL } });
    try {
      const state = await setup.get("/api/v1/setup/status");
      expect(state.ok()).toBe(true);
      const env = realpathSync(required("OCW_E2E_ENV_FILE"));
      const marker = env + ".folders-initialized";
      const info = lstatSync(env);
      const fixture = [required("COMPOSE_PROJECT_NAME"), API_URL, info.dev, info.ino].join("|");
      const status = (await state.json()).setupComplete;
      if (status === true) {
        const file = lstatSync(marker);
        if (
          !file.isFile() ||
          file.mode & 0o077 ||
          file.size > 512 ||
          readFileSync(marker, "utf8") !== fixture
        )
          throw new Error("Refuse an initialized stack outside this disposable run");
      } else {
        expect(status).toBe(false);
        const created = await setup.post("/api/v1/setup", { data: { ...ADMIN, token: SETUP_TOKEN } });
        expect(created.ok(), "create only this test's organization").toBe(true);
        writeFileSync(marker, fixture, { flag: "wx", mode: 0o600 });
      }
      initialized = true;
    } finally {
      await setup.dispose();
    }
  }
  const admin = await apiAs(ADMIN);
  const contexts = [admin];
  const cell = new FakeCellPlugin({
    apiUrl: API_URL,
    token: required("OCW_CELL_TOKEN"),
    autoAck: true,
    autoReply: true,
    autoDone: true,
  });
  const close = async () => {
    await cell.stop();
    for (const c of contexts) await c.dispose();
  };
  try {
    await cell.start();
    const actor = async (name: string) => {
      const person = { name, email: randomUUID() + "@example.test", password: "Test-" + randomUUID() };
      const id = await ensureMember(admin, person, "developer");
      const api = await apiAs(person);
      contexts.push(api);
      return { id, api, signIn: (login: (account: typeof person) => Promise<void>) => login(person) };
    };
    const owner = await actor("Sam " + run),
      peer = await actor("Ana " + run);
    const agent = async (api: APIRequestContext) => {
      const creation = await api.post("/api/v1/agents/personal", {
        data: { instructions: "Use the requested tool only.", modelProvider: "mock", modelId: "mock-1" },
      });
      expect(creation.ok(), "new synthetic personal agent").toBe(true);
      const body = (await creation.json()) as { agent: { id: string }; dmId: string };
      // Phase 35 (D-17): a normal agent, no running interview left behind (the owner cannot skip it).
      expect(await endInterview(body.agent.id), "the synthetic agent's interview is ended").toBe("skipped");
      await expect
        .poll(
          async () => {
            const res = await api.get("/api/v1/agents");
            return ((await res.json()) as { agents: { id: string; status: string }[] }).agents.find(
              (a) => a.id === body.agent.id,
            )?.status;
          },
          { timeout: 30000 },
        )
        .toBe("ready");
      return { id: body.agent.id, dmId: body.dmId };
    };
    const bot = await agent(owner.api),
      other = await agent(peer.api);
    const execute = async (calls: unknown[], subject = owner, target = bot) => {
      const from = cell.folderRequests.length,
        first = cell.replies.length;
      const msg = calls.map((call) => "[[call ocw_local_folder " + JSON.stringify(call) + "]]").join("\n");
      const posted = await postAs(subject.api, target.dmId, msg);
      await expect
        .poll(() => cell.replies.slice(first).some((r) => r.mention.message.id === posted.id), {
          timeout: 45000,
        })
        .toBe(true);
      const reply = cell.replies.slice(first).find((r) => r.mention.message.id === posted.id)!;
      return {
        turn: reply.mention.turn,
        results: cell.folderRequests
          .slice(from)
          .filter((r) => r.eventId === reply.mention.eventId)
          .map((r) => r.result),
      };
    };
    return { admin, owner, peer, bot, other, cell, execute, close };
  } catch (error) {
    await close();
    throw error;
  }
}
export type FolderTestUsers = Awaited<ReturnType<typeof folderTestUsers>>;

/** The only sign-in allowed by this fixture is the synthetic issuer started by
 * the locked runner. Follow its redirect in memory. Never visit the callback. */
export async function syntheticFolderPool(admin: APIRequestContext) {
  assertFolderStack();
  if (
    process.env.OCW_CHATGPT_AUTH_BASE_URL !== "http://127.0.0.1:6391/siwc" ||
    process.env.OCW_CHATGPT_API_BASE_URL !== "http://127.0.0.1:6391/v1"
  )
    throw Error("The isolated model and sign-in stubs are required");
  const label = "Synthetic folder account";
  const pool = await admin.get("/api/v1/account-pool");
  expect(pool.ok()).toBe(true);
  const current = (await pool.json()) as { chatgpt: { accounts: { label: string; kind: string }[] } };
  if (current.chatgpt.accounts.some((a) => a.kind === "server_chatgpt" && a.label === label)) return;
  const route = "/api/v1/account-pool/chatgpt/server-sign-ins";
  const response = await admin.post(route, { data: {} });
  expect(response.ok()).toBe(true);
  const { flowId, authorizeUrl } = (await response.json()) as { flowId: string; authorizeUrl: string };
  const url = new URL(authorizeUrl);
  if (
    url.origin !== "http://127.0.0.1:6391" ||
    !url.pathname.startsWith("/siwc/") ||
    url.username ||
    url.password
  )
    throw Error("Unexpected fixture sign-in origin");
  const authorization = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  const redirectUrl = authorization.headers.get("location");
  if (
    !redirectUrl ||
    new URL(redirectUrl).protocol !== "http:" ||
    !["localhost", "127.0.0.1"].includes(new URL(redirectUrl).hostname)
  )
    throw Error("Expected a synthetic loopback redirection");
  const finish = await admin.post(route + "/complete", { data: { flowId, redirectUrl, label } });
  expect(finish.ok()).toBe(true);
  expect((await finish.json()).kind).toBe("server_chatgpt");
}

export const folderCaptureList = {
  desktop: [
    "grant-review",
    "offline-revoke",
    "git-preview",
    "archive-preview",
    "review-conflict",
    "apply-partial",
    "recovery-copy",
  ],
  web: ["device-status", "write-approval", "server-busy", "awaiting-stop", "review-on-origin"],
} as const;
export type FolderStem = (typeof folderCaptureList)[keyof typeof folderCaptureList][number];
const allStems = new Set<string>([...folderCaptureList.desktop, ...folderCaptureList.web]);
export function folderCaptureName(stem: string, width: number, dark: boolean) {
  if (!allStems.has(stem) || ![390, 1440].includes(width)) throw Error("Unsupported folder evidence surface");
  return "0736-" + stem + "-" + width + (dark ? "-dark" : "") + ".png";
}
export function folderCaptureSafe(text: string) {
  // Check the same portable text policy used for the source, plus values
  // specific to browser forms. Decode ASCII URI escapes without depending
  // on the rest of the page being a well-formed URL.
  const credentials =
    /(?:\b(?:Bearer|Basic)\s+\S{8,}|\b(?:access[_-]?token|api[_-]?key)\s*[:=]\s*\S{8,}|\bsk-[a-z0-9_-]{16,}|\beyJ[a-z0-9_-]{10,}\.[a-z0-9_-]{10,}\.[a-z0-9_-]{10,})/i;
  let sample = text;
  for (let depth = 0; depth < 3; depth++) {
    if (!folderTextAllowed(sample) || credentials.test(sample)) return false;
    const decoded = sample.replace(/%([0-7][0-9a-f])/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (decoded === sample) return true;
    sample = decoded;
  }
  return false;
}
