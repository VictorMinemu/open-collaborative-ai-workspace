import { describe, expect, it } from "vitest";
import { convertSpec, createConverter } from "./convert";
import type { RunResult } from "./sandboxes";

const doc = { format: "pdf", ext: "docx", bytes: "aGk=" } as const;
function fixture(run: () => Promise<RunResult>, timeoutMs = 1000) {
  const removed: string[] = [];
  let created = 0;
  const convert = createConverter({
    ns: "ocw-unit",
    image: "sandbox:test",
    timeoutMs,
    docker: {
      async request(method, path) {
        if (path.startsWith("/containers/create")) return { status: 201, body: { Id: String(++created) } };
        if (method === "DELETE") removed.push(path);
        return { status: 204, body: null };
      },
    },
    sandboxes: { dockerRuntime: async () => "runsc", run },
  });
  return { convert, removed };
}
describe("one-shot converter", () => {
  it("is confined to a fixed image, tmpfs and no network, and has no bot label", () => {
    const spec = convertSpec({ image: "sandbox:test", runtime: "runsc", ns: "ocw-test" });
    expect(spec).toMatchObject({
      User: "10001:10001",
      Labels: { "ocw.kind": "convert" },
      HostConfig: {
        Runtime: "runsc",
        ReadonlyRootfs: true,
        NetworkMode: "none",
        Mounts: [],
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
      },
    });
    expect(spec.Labels).not.toHaveProperty("ocw.sandbox");
    expect(spec.HostConfig.Tmpfs["/work"]).toContain("noexec");
  });
  it("refuses the third concurrent conversion and removes each completed helper", async () => {
    let finish: (r: RunResult) => void = () => {};
    const pending = new Promise<RunResult>((resolve) => {
      finish = resolve;
    });
    const { convert, removed } = fixture(() => pending);
    const first = convert(doc),
      second = convert(doc);
    expect(await convert(doc)).toEqual({ ok: false, code: "busy" });
    finish({ exitCode: 0, stdout: Buffer.from("%PDF-1.5"), overflow: false });
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    expect(removed).toHaveLength(2);
  });
  it("removes a hung container, caps output and exposes only known failure codes", async () => {
    const { convert, removed } = fixture(() => new Promise(() => {}), 20);
    expect(await convert(doc)).toEqual({ ok: false, code: "timeout" });
    expect(removed).toHaveLength(1);
    for (const [exitCode, code] of [
      [64, "unsupported"],
      [65, "too_large"],
      [70, "failed"],
      [124, "timeout"],
      [127, "update_pending"],
    ] as const) {
      const failed = fixture(async () => ({ exitCode, stdout: Buffer.from("private"), overflow: false }));
      expect(await failed.convert(doc)).toEqual({ ok: false, code });
      expect(failed.removed).toHaveLength(1);
    }
  });
});
