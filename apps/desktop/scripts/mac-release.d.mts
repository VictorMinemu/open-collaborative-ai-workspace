type Target = { platform: string; arch: string; version: string };
type Provider = {
  identity: string;
  team: string;
  run(tool: string, args: readonly string[]): string;
  notarize(file: string): Promise<string>;
};
type Helper = { platform: string; arch: string; protocol: number; sha256: string };
type NamedHelper = Helper & { basename: string; bytes: number };
type Helpers = {
  control: { purpose: string; targets: (NamedHelper & { base64: string })[] };
  checkout?: { purpose: string; artifacts: { metadata: NamedHelper; bytes: string }[] };
  outDir?: string;
  folderHelper?: Helper;
};
type MacRelease = {
  signDesktopHelpers(helpers: Helpers): Promise<void>;
  builderConfig(work: string): {
    forceCodeSigning: true;
    extraResources: { from: string; to: "app-update.yml" }[];
    mac: {
      identity: string;
      entitlements: string;
      entitlementsInherit: string;
      target: { target: string; arch: string[] }[];
      signIgnore: string[];
    };
  };
  signTerminal(dir: string): void;
  checkHelpers(dir: string, manifest: Buffer): void;
  finish(
    directory: string,
    inspect: () => Promise<{
      version: string;
      releaseBuild: boolean;
      manifest: Buffer;
      sha256: string;
      executableSha256: string;
    }>,
  ): Promise<void>;
};
export function createMacRelease(target: Target, provider: Provider): MacRelease;
export function productionMacRelease(target: Target): MacRelease;
