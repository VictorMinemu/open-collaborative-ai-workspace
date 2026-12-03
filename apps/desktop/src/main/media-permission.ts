// 07.13.1.1.5 (D-07, ADR-0052): the microphone, for dictation. It is granted only for audio, only to the workspace's own
// web origin, and only while macOS allows it; video, screen capture and every other origin stay denied, as every
// device API is. Pure decisions (no `electron` import) so they are unit-tested; security.ts wires them into the
// session's permission handlers.

/** What the session's permission request handler does with one request. */
export type MediaRequestDecision = "allow-audio" | "deny" | "not-media";

/** macOS's microphone status (`systemPreferences.getMediaAccessStatus("microphone")`). */
export type MicrophoneStatus = "not-determined" | "granted" | "denied" | "restricted" | "unknown";

/**
 * A `media` request is allowed only when it asks for exactly audio and comes from the workspace's web origin;
 * any other `media` request is denied. Other permissions answer `not-media`: the existing allow list decides them.
 */
export function mediaRequestDecision(input: {
  permission: string;
  mediaTypes: ReadonlyArray<"video" | "audio"> | undefined;
  requestingUrl: string | undefined;
  isWebOrigin: (url: string | undefined) => boolean;
}): MediaRequestDecision {
  if (input.permission !== "media") return "not-media";
  const types = input.mediaTypes ?? [];
  const audioOnly = types.length > 0 && types.every((t) => t === "audio");
  return audioOnly && input.isWebOrigin(input.requestingUrl) ? "allow-audio" : "deny";
}

/**
 * The permission check for `media`: true only for audio from the workspace's web origin. `null` for every other
 * permission, which the existing allow list decides.
 */
export function mediaCheckAllowed(input: {
  permission: string;
  mediaType: "video" | "audio" | "unknown" | undefined;
  requestingOrigin: string;
  isWebOrigin: (url: string | undefined) => boolean;
}): boolean | null {
  if (input.permission !== "media") return null;
  return input.mediaType === "audio" && input.isWebOrigin(input.requestingOrigin);
}

/**
 * Whether the OS lets the app use the microphone. On macOS: granted → yes; not determined → ask once (the system
 * prompt shows NSMicrophoneUsageDescription); denied, restricted or unknown → no, without asking (the person changes it
 * in System Settings). Other platforms have no per-app prompt here: yes.
 */
export async function microphoneAccess(input: {
  platform: NodeJS.Platform;
  status: MicrophoneStatus;
  ask: () => Promise<boolean>;
}): Promise<boolean> {
  if (input.platform !== "darwin") return true;
  if (input.status === "granted") return true;
  if (input.status === "not-determined") return input.ask();
  return false;
}
