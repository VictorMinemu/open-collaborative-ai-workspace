export const MARK: "ocwRequiredBelow";
export function readRequiredBelow(file: string): string | null;
export function requiredMark(
  floor: string | null,
  version: string,
  options?: { published?: boolean },
): string | null;
export function markManifest(file: string, mark: string | null): void;
