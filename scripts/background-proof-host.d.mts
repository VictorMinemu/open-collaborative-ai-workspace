export type InstalledHolder = (
  event: string,
  agent: string,
  organization: string,
  lane: string,
) => string | undefined;
export type Reported = (eventId: string) => Promise<void>;
export function withInstalledCell(
  run: (holder: InstalledHolder, reported: Reported) => Promise<void>,
): Promise<void>;
export function validateRunning(env: NodeJS.ProcessEnv): {
  api: number;
  model: number;
  project: string;
  image: string;
  run: string;
};
