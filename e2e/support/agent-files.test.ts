import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createFakeModelServer } from "../../infra/fake-model/server.mjs";
import { beaconHits, filesUrl, resetBeacons, seedSandboxFiles } from "./agent-files";
import { passwordPdf } from "./pdf-fixtures";

/**
 * 07.25-19: the agent-files helpers that need no stack, against the fake server (its beacon counter and its fake
 * sandboxd mount, no Docker). The API-backed ones (seedSavedFile, seedChatAttachment, fillSavedQuota) and the page ones
 * (treeRow, openFileMenu) are exercised by the Files journey specs.
 */

const TOKEN = "e2e-sandbox-token-test-0123456789abcdef";
const ORG = crypto.randomUUID();
let server: ReturnType<typeof createFakeModelServer>;
let base = "";
const saved = { ...process.env };

beforeAll(async () => {
  server = createFakeModelServer({ sandboxToken: TOKEN });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  for (const key of ["OCW_SANDBOX_URL", "OCW_SANDBOX_TOKEN", "OCW_E2E_SANDBOX", "OCW_E2E_FAKE_URL"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const useFake = () => {
  process.env.OCW_SANDBOX_URL = `${base}/__sandboxd`;
  process.env.OCW_SANDBOX_TOKEN = TOKEN;
  process.env.OCW_E2E_SANDBOX = "fake";
  process.env.OCW_E2E_FAKE_URL = base;
};

const download = async (target: { orgId: string; agentId: string }, path: string) => {
  const res = await fetch(`${base}/__sandboxd/v1/files/download`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ target, path }),
  });
  return Buffer.from(((await res.json()) as { data: string }).data, "base64");
};

describe("agent-files helpers", () => {
  it("filesUrl encodes each segment of the ref and keeps a folder's trailing slash", () => {
    expect(filesUrl("b1")).toBe("/agent/b1/files");
    expect(filesUrl("b1", "saved")).toBe("/agent/b1/files/saved");
    expect(filesUrl("b1", "sandbox", "site/")).toBe("/agent/b1/files/sandbox/site/");
    expect(filesUrl("b1", "sandbox", "reports/Q3 #1.pdf")).toBe(
      "/agent/b1/files/sandbox/reports/Q3%20%231.pdf",
    );
    expect(filesUrl("b1", "memory", "s1/notes/a.md")).toBe("/agent/b1/files/memory/s1/notes/a.md");
  });

  it("seedSandboxFiles writes binary and text files byte-identical and fills the hostile page's bases", async () => {
    useFake();
    const agentId = crypto.randomUUID();
    const pdf = passwordPdf("orchid-42");
    const hostile = readFileSync(new URL("./fixtures/hostile.html", import.meta.url));
    const sizes = await seedSandboxFiles(
      agentId,
      [
        { path: "reports/q3.pdf", bytes: pdf },
        { path: "site/hostile.html", bytes: hostile },
        { path: "notes.md", bytes: "# Notes ✓" },
      ],
      ORG,
    );
    const target = { orgId: ORG, agentId };
    expect((await download(target, "reports/q3.pdf")).equals(pdf)).toBe(true);
    expect((await download(target, "notes.md")).toString("utf8")).toBe("# Notes ✓");
    const page = (await download(target, "site/hostile.html")).toString("utf8");
    expect(page).toContain(`const BEACON = "${base}/__beacon";`);
    expect(page).not.toContain("__OCW_BEACON_BASE__");
    expect(page).not.toContain("__OCW_API_BASE__");
    expect(sizes).toEqual([pdf.length, Buffer.byteLength(page), Buffer.byteLength("# Notes ✓")]);
  });

  it("seedSandboxFiles refuses the real broker before sending anything", async () => {
    useFake();
    process.env.OCW_E2E_SANDBOX = "real";
    await expect(seedSandboxFiles(crypto.randomUUID(), [{ path: "a.txt", bytes: "a" }], ORG)).rejects.toThrow(
      /real sandboxd/u,
    );
  });

  it("beaconHits and resetBeacons read and clear the fake server's counter", async () => {
    useFake();
    await resetBeacons();
    await fetch(`${base}/__beacon/img`);
    await fetch(`${base}/__beacon/img`);
    expect(await beaconHits("img")).toBe(2);
    await resetBeacons();
    expect(await beaconHits("img")).toBe(0);
    delete process.env.OCW_E2E_FAKE_URL;
    await expect(beaconHits("img")).rejects.toThrow(/OCW_E2E_FAKE_URL is not set/u);
  });
});
