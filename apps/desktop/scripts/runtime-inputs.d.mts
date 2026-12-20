export type RuntimeInput = Readonly<{
  version: string;
  platform: string;
  arch: string;
  archive: string;
  archiveBytes: number;
  archiveSha256: string;
  executableBytes: number;
  executableSha256: string;
  licenseBytes: number;
  licenseSha256: string;
}>;

export function runtimeInput(platform: string, arch: string): RuntimeInput;
export function verifyRuntimeExecutable(path: string, platform: string, arch: string): void;
export function verifyStandalone(resources: string, platform?: string, arch?: string): string;
export function standaloneDaemon(resources: string): {
  command: string;
  entry: string;
  cwd: string;
  manifest: unknown;
};
export function stageStandalone(input: {
  resources: string;
  archives?: string;
  platform: string;
  arch: string;
}): string;
