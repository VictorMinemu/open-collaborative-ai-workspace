import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { type APIRequestContext, expect } from "@playwright/test";
import { startFakeDevice } from "./work-zone-device";
import { creationTargets, setDeviceProjectCreate } from "./work-zone-everyone";
import { shareDevice } from "./work-zone-projects";

type Team = { name: string; id: string };

/** Enroll one real service daemon and grant only this test's developer the right to use it. */
export async function workServer(
  admin: APIRequestContext,
  api: APIRequestContext,
  userId: string,
  role: "member" | "lead" = "member",
) {
  const tag = randomUUID().slice(-6);
  const create = async (name: string, parentId: string | null): Promise<Team> => {
    const res = await admin.post("/api/v1/units", {
      data: { name, parentId, kind: parentId ? "team" : "department" },
    });
    expect(res.ok(), await res.text()).toBe(true);
    return res.json();
  };
  const parent = await create("Operations " + tag, null);
  const team = async (name: string) => {
    const t = await create(name, parent.id);
    const add = await admin.post("/api/v1/units/" + t.id + "/members", { data: { userId, role } });
    expect(add.ok(), await add.text()).toBe(true);
    return t;
  };
  const sales = await team("Sales");
  const support = await team("Support");
  const finance = await team("Finance");
  const fixtureRoot = join(import.meta.dirname, "..", "..", "tmp");
  mkdirSync(fixtureRoot, { recursive: true });
  const root = mkdtempSync(join(fixtureRoot, "0730-" + tag + "-"));
  const name = "Autofy server " + tag;
  const device = await startFakeDevice(admin, {
    name,
    projectName: "Reports-" + tag,
    host: "service",
    projectsRoot: root,
    fixtureRoot: join(fixtureRoot, ".."),
    env: { TMPDIR: root },
  });
  try {
    await setDeviceProjectCreate(admin, device.deviceId, true);
    await shareDevice(admin, device.deviceId, userId);
    await expect
      .poll(async () => (await creationTargets(api)).map((d) => d.deviceId), { timeout: 30000 })
      .toContain(device.deviceId);
  } catch (err) {
    await device.stop();
    throw err;
  }
  return { device, root, name, sales, support, finance, tag };
}
