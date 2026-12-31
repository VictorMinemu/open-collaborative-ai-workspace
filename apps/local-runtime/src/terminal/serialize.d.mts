import type { ITerminalAddon } from "@xterm/headless";

export interface Serializer extends ITerminalAddon {
  serialize(options?: { scrollback?: number }): string;
}
export function createSerializer(): Serializer;
