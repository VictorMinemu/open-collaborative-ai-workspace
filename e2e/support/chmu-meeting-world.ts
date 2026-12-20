import { randomUUID } from "node:crypto";
import { type APIRequestContext, type APIResponse, expect, type Page } from "@playwright/test";
import { BASE_URL } from "./actors";
import { FAKE_MCP_HOST, FAKE_URL } from "./bot-tools";
import { chmuFixtures } from "./chmu-fixtures";

export const meetingApi = "/api/v1/me/meetings";
const fresh = () => "minutes-" + randomUUID().slice(0, 8);
type Changes = {
  revision?: number;
  hidden?: boolean;
  moveMinutes?: number;
  cancelled?: boolean;
  now?: number;
  revoked?: boolean;
};
function checkFixture() {
  if (
    !/^http:\/\/127\.0\.0\.1:69\d\d$/u.test(FAKE_URL) ||
    FAKE_MCP_HOST !== "fake-mcp:" + new URL(FAKE_URL).port
  )
    throw new Error("Expected the isolated meetings fixture");
}

export async function controlMeetings(changes?: Changes) {
  checkFixture();
  const response = await fetch(
    FAKE_URL + "/__fake/meetings",
    changes
      ? {
          method: "POST",
          redirect: "error",
          body: JSON.stringify({ account: "atlas", ...changes }),
        }
      : { redirect: "error" },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    transcriptions: number;
    inferences: number;
    calls: { method: string; count: number; account: string }[];
  };
}

async function checked(res: Promise<APIResponse>) {
  const response = await res;
  expect(response.ok(), "Local fixture response " + response.status()).toBe(true);
  return response;
}
async function add(api: APIRequestContext, path: string, data: unknown) {
  const result = await checked(api.post("/api/v1/" + path, { data }));
  return (await result.json()) as { id: string };
}

export async function meetingWorld() {
  checkFixture();
  const people = await chmuFixtures();
  const { owner, peer, peerId } = people;
  let serverId = "";
  const close = async () => {
    try {
      if (serverId) await checked(owner.delete("/api/v1/mcp-servers/" + serverId + "?clearConnections=true"));
    } finally {
      await people.close();
    }
  };
  try {
    const initial = await controlMeetings({
      now: Date.now(),
      revision: 1,
      hidden: false,
      revoked: false,
      moveMinutes: 0,
      cancelled: false,
    });
    const server = await add(owner, "mcp-servers", {
      name: fresh(),
      url: "http://" + FAKE_MCP_HOST + "/meetings/mcp",
      transport: "streamable-http",
      authMode: "per_member_secret",
      personalAllowed: true,
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
    });
    serverId = server.id;
    const connect = async (label: string, profile: string) => {
      const result = await checked(
        peer.post("/api/v1/connectors/" + serverId + "/accounts", {
          data: { label, secret: "fixture-" + profile },
        }),
      );
      return "account:" + String((await result.json()).account.id);
    };
    const work = await connect("Work", "atlas"),
      other = await connect("Research", "summit");
    const channel = async () => {
      const name = fresh();
      const parent = await add(owner, "units", {
        kind: "department",
        name: name + " department",
        parentId: null,
      });
      const project = await add(owner, "units", { kind: "project", name, parentId: parent.id });
      await add(owner, "units/" + project.id + "/members", { userId: peerId, role: "member" });
      const { id } = await add(owner, "channels", { name, visibility: "private", unitId: project.id });
      const include = (userId: string) =>
        add(owner, "channels/" + id + "/members", { kind: "user", id: userId });
      await include(peerId);
      return { id, name, include };
    };
    const open = async (page: Page) => {
      await page.goto(BASE_URL + "/agent/meetings");
      await expect(page.getByRole("heading", { name: "Recordings", exact: true })).toBeVisible();
    };
    return { ...people, initial, work, other, serverId, channel, open, close };
  } catch (e) {
    await close();
    throw e;
  }
}

export async function modelAction(page: Page, button: string) {
  const picker = page.getByRole("combobox", { name: "Model", exact: true });
  await expect(picker).toBeEnabled();
  await picker.selectOption({ index: 1 });
  await page.getByRole("button", { name: button, exact: true }).click();
}
