import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { controlSocketPath, toolControlClient } from "../control-socket.js";
import { fetchSessionTools, readSessionShimConfig } from "../session-tools/mcp-shim.js";
import { SessionToolRelay } from "../session-tools/relay.js";
import { probeFolderIsolation } from "./isolation.js";
import { folderWorkerControl } from "./worker.js";

const homes: string[] = [];
async function fixtureHome() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ocw-fs-")));
  homes.push(home);
  return home;
}
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

if (process.platform !== "win32") {
  it("serves a live skill through the private worker and removes its own socket and token on closure", async () => {
    const home = await fixtureHome();
    const session = randomUUID();
    const skills = new SessionToolRelay({ ocwHome: home, send: () => false, rootsFor: () => [] });
    const handle = skills.forSession(session);
    const socket = controlSocketPath(home);
    let active: string | undefined = session;
    let retiring = false;
    const control = folderWorkerControl(
      home,
      {
        shimList: async (request, signal) => {
          const tools = await skills.shimList(request, signal);
          if (retiring) active = undefined;
          return tools;
        },
        shimCall: skills.shimCall.bind(skills),
      },
      () => active,
    );
    try {
      const dir = join(home, "skills", "aaaaaaaaaaaa");
      await mkdir(join(dir, "skills", "sample"), { recursive: true });
      await writeFile(
        join(dir, "skills", "sample", "SKILL.md"),
        "---\nname: sample\ndescription: A sample.\n---\n\nSynthetic example.\n",
      );
      handle.useSkills?.({ dir, names: ["sample"] });
      const tokenFile = await handle.shimTokenFile();
      const config = await readSessionShimConfig({
        OCW_HOME: home,
        OCW_SESSION_TOOLS_SESSION: session,
        OCW_SESSION_TOOLS_TOKEN_FILE: tokenFile,
      });
      await control.listen();
      const tools = await fetchSessionTools(config);
      expect(tools.map((t) => t.name)).toEqual(["skill_read"]);
      const call = toolControlClient("session");
      const answer = await call(
        socket,
        {
          cmd: "sessionToolCall",
          tool: "skill_read",
          session,
          token: config.token,
          args: { name: "sample" },
        },
        3000,
      );
      expect(answer).toMatchObject({
        ok: true,
        result: {
          isError: false,
          content: [{ type: "text", text: expect.stringContaining("Synthetic example.") }],
        },
      });
      // The lease retires while the accepted list is being read. The
      // worker must check again before returning that result.
      retiring = true;
      await expect(fetchSessionTools(config)).rejects.toThrow(
        "the daemon did not allow this session's tools",
      );
      expect(active).toBeUndefined();
      await control.close();
      await skills.stop();
      for (const path of [socket, tokenFile])
        await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await control.close();
      await skills.stop();
    }
  });
}

it("does not advertise a service on the strength of a host flag", async () => {
  const home = await fixtureHome();
  await writeFile(join(home, "control"), "host-only");
  const probe = await probeFolderIsolation(home);
  expect(probe).toMatchObject({ ready: false });
  expect(JSON.stringify(probe)).not.toContain(home);
  expect(await readFile(join(home, "control"), "utf8")).toBe("host-only");
});
