import { randomUUID } from "node:crypto";
import { CONVERT_LIMITS, type SandboxdConvertAnswer, type SandboxdConvertInput } from "@ocw/contracts";
import type { Docker } from "./docker";
import type { Sandboxes } from "./sandboxes";
import { convertSpec } from "./spec";

export { convertSpec } from "./spec";

interface ConverterOptions {
  ns: string;
  image: string;
  docker: Pick<Docker, "request">;
  sandboxes: Pick<Sandboxes, "dockerRuntime" | "run">;
  timeoutMs?: number;
}

export type Converter = (input: SandboxdConvertInput) => Promise<SandboxdConvertAnswer>;

/** An ephemeral, network-none helper per conversion. Always remove by the id returned to this create. */
export function createConverter({
  ns,
  image,
  docker,
  sandboxes,
  timeoutMs = CONVERT_LIMITS.timeoutMs,
}: ConverterOptions): Converter {
  let active = 0;
  return async (input) => {
    if (active >= CONVERT_LIMITS.concurrent) return { ok: false, code: "busy" };
    const bytes = Buffer.from(input.bytes, "base64");
    if (bytes.length > CONVERT_LIMITS.input) return { ok: false, code: "too_large" };
    if (!bytes.length || bytes.toString("base64") !== input.bytes) return { ok: false, code: "failed" };
    active++;
    let containerId: string | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const spec = convertSpec({ ns, image, runtime: await sandboxes.dockerRuntime() });
      const result = await docker.request(
        "POST",
        "/containers/create?name=ocw-convert-" + ns + "-" + randomUUID(),
        spec,
      );
      const id = (result.body as { Id?: unknown } | null)?.Id;
      if (result.status !== 201 || typeof id !== "string" || !id) return { ok: false, code: "failed" };
      containerId = id;
      const started = await docker.request("POST", "/containers/" + encodeURIComponent(id) + "/start");
      if (started.status !== 204) return { ok: false, code: "failed" };
      const run = sandboxes.run(
        { kind: "convert", containerId },
        ["/usr/local/bin/ocw-convert", input.format, input.ext],
        { stdin: bytes, maxStdout: CONVERT_LIMITS.output, timeoutMs, workingDir: "/work" },
      );
      const done = await Promise.race([
        run,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        }),
      ]);
      if (!done || done.exitCode === 124) return { ok: false, code: "timeout" };
      if (done.overflow || done.exitCode === 65) return { ok: false, code: "too_large" };
      if (done.exitCode === 64) return { ok: false, code: "unsupported" };
      if (done.exitCode === 127) return { ok: false, code: "update_pending" };
      if (done.exitCode !== 0 || !done.stdout.length) return { ok: false, code: "failed" };
      return { ok: true, bytes: done.stdout.toString("base64") };
    } catch {
      return { ok: false, code: "failed" };
    } finally {
      clearTimeout(timer);
      if (containerId)
        await docker
          .request("DELETE", "/containers/" + encodeURIComponent(containerId) + "?force=1&v=1")
          .catch(() => undefined);
      active--;
    }
  };
}
