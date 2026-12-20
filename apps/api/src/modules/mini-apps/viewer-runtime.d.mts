export function viewerDestination(
  fragment: string,
  parents: { member?: string | undefined; desktop?: string | undefined; public?: string | undefined },
): { context: "member" | "public"; target: string; correlation: string } | null;
export function validInitialization(
  value: unknown,
  correlation: string,
  context: "member" | "public",
): boolean;
