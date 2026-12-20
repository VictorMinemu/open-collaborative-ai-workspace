import { PINNED_RUNTIME_VERSIONS, type RuntimeId } from "@ocw/contracts";
import { delegatedRoot, type LinuxFolderKernel, qualifyFolderKernel } from "./linux.js";
import { FolderFault } from "./native.js";
import { inspectAdapter, installation, type QualifiedInstallation } from "./worker-client.js";

export { qualifyFolderKernel, stopFolderGroup } from "./linux.js";
export interface QualifiedHost {
  ready: true;
  kernel: LinuxFolderKernel;
  runtimes: RuntimeId[];
  versions: Partial<Record<RuntimeId, string>>;
  verify: (runtime: RuntimeId) => Promise<QualifiedInstallation>;
}
export type IsolationIssue =
  | "linux_required"
  | "delegation_required"
  | "namespace_required"
  | "adapter_unqualified";
const unavailable = (reason: IsolationIssue) => ({ ready: false as const, reason });
/** A namespace check is necessary, never sufficient. A caller cannot supply
 * a boolean, a command, a binary path or a simulated platform to qualify. */
export async function probeFolderIsolation(
  home: string,
): Promise<QualifiedHost | ReturnType<typeof unavailable>> {
  if (process.platform !== "linux" || !process.getuid?.()) return unavailable("linux_required");
  if (!(await delegatedRoot().catch(() => null))) return unavailable("delegation_required");
  const proof = await qualifyFolderKernel(home).catch(() => null);
  if (!proof) return unavailable("namespace_required");
  const { kernel } = proof;
  const passed = new Map<RuntimeId, QualifiedInstallation>();
  const versions: Partial<Record<RuntimeId, string>> = {};
  for (const runtime of ["claude-code", "codex"] as const) {
    try {
      const cli = await installation(runtime);
      await inspectAdapter(home, kernel, cli);
      passed.set(runtime, cli);
      versions[runtime] = PINNED_RUNTIME_VERSIONS[runtime].cli;
    } catch (error) {
      if (error instanceof FolderFault && error.code === "busy") return unavailable("namespace_required");
    }
  }
  if (!passed.size) return unavailable("adapter_unqualified");
  return {
    ready: true,
    kernel,
    runtimes: [...passed.keys()],
    versions,
    verify: async (runtime) => {
      const expected = passed.get(runtime);
      if (!expected) throw new FolderFault("unsupported");
      const actual = await installation(runtime);
      if (actual.identity !== expected.identity || actual.cli !== expected.cli)
        throw new FolderFault("stale");
      return actual;
    },
  };
}
export function folderIsolationGuidance(reason: IsolationIssue) {
  return reason === "linux_required"
    ? "Server folders require a qualified Linux service."
    : reason === "delegation_required"
      ? "Server folders require a delegated process group."
      : reason === "namespace_required"
        ? "Server folders require isolated process and mount namespaces."
        : "Server folders require a qualified proxy-only adapter.";
}
