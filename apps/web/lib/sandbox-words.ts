import { ApiRequestError } from "./api";

/** What a sandbox is, in one sentence: no screen says "sandbox" to a person without it (ADR-0155). */
export const sandboxIs = (agentName: string): string =>
  `This is ${agentName}'s own isolated computer, where it creates files and runs programs.`;

/** Why a sandbox did not start, in words the person can act on. */
export function sandboxStartError(err: unknown): string {
  switch (err instanceof ApiRequestError ? err.code : "") {
    case "cap_reached":
      return "Your organization is running as many sandboxes as it allows. Try again in a few minutes, or ask an admin to raise the limit.";
    case "cpu_budget":
      return "Your organization used its sandbox time for today. It starts again tomorrow, or an admin can raise the limit.";
    case "disk_full":
      return "There is no room left. Delete files to make room, or ask an admin to raise the limit.";
    case "killed":
    case "sandbox_off":
    case "bot_off":
      return "The sandbox was turned off a moment ago.";
    default:
      return "It didn't start. Try again in a moment; if it keeps happening, tell an admin.";
  }
}
