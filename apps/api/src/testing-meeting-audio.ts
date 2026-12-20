import { randomUUID } from "node:crypto";
import { type TestClient, WEB_ORIGIN } from "./testing";
import { ok } from "./testing-connectors";
import { wavBytes } from "./testing-dictation";
import { type MeetingWorld, meetingsPath } from "./testing-meetings";

export function meetingAudio(w: MeetingWorld) {
  const open = async (seconds: number) => {
    const result = await ok(
      w.invoke("POST", "/audio", { engine: "self_hosted", totalFrames: seconds * 16000, confirm: true }),
      201,
    );
    return String(result.id);
  };
  const status = async (id: string) => ok(w.invoke("GET", "/audio/" + id));
  const upload = async (
    id: string,
    part: number,
    seconds: number,
    opts: {
      as?: TestClient;
      marker?: string;
      requestKey?: string;
      replace?: string;
      body?: Buffer;
      type?: string;
    } = {},
  ) => {
    const requestKey = opts.requestKey ?? randomUUID();
    const path =
      `${meetingsPath}/audio/${id}/segments/${part}/${requestKey}` +
      (opts.replace ? "?replace=" + opts.replace : "");
    const body = opts.body ?? Buffer.from(wavBytes({ seconds }));
    if (!opts.body) body.write(opts.marker ?? "FAKE:MEETING", 44);
    const res = await fetch(w.stack.baseUrl + path, {
      method: "POST",
      headers: {
        origin: WEB_ORIGIN,
        cookie: (opts.as ?? w.sam).cookieHeader,
        "content-type": opts.type ?? "audio/wav",
      },
      body,
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
      requestKey,
      headers: res.headers,
    };
  };
  return { open, status, upload };
}
