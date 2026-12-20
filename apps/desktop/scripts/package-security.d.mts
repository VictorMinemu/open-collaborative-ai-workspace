export function packagePolicy(platform: string, arch: string): Readonly<Record<string, boolean>>;
export function checkFuses(wire: unknown, platform: string, arch: string): void;
export function createResourceManifest(
  daemon: string,
  platform: string,
  arch: string,
  application: string,
): Buffer;
export function verifyResourceManifest(
  daemon: string,
  platform: string,
  arch: string,
  manifest: Buffer,
  application: string,
): void;
type Archive = {
  application: string;
  sha256: string;
  headerHash: string;
  manifest: Buffer;
  version: string;
  releaseBuild: boolean;
};
type Companion = Pick<Archive, "manifest" | "version" | "releaseBuild">;
export function stageDaemon(source: string, stage: string): void;
export function applicationDigest(dist: string): string;
export function checkResourceCopy(release: string, platform: string, archive: Companion): void;
export function writeResourceCopy(release: string, platform: string, archive: Companion): void;
export function readArchive(resources: string, expected: string): Archive;
export function inspectPackage(
  resources: string,
  platform: string,
  arch: string,
  dist: string,
): Promise<Archive & { executableSha256: string }>;
