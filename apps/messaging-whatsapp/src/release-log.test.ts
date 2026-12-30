import type { PersonalTrace } from "@ocw/contracts";
import { expect, it } from "vitest";
import { RELEASE_LINES, releaseLog } from "./release-log";

const OWN = "34600000099@s.whatsapp.net";
function watched() {
  const words: PersonalTrace[] = [];
  const log = releaseLog({
    trace: (w) => void words.push(w),
    historyLost: () => {},
    fromPhone: () => false,
    own: (jid) => typeof jid === "string" && jid.replace(/:\d+@/, "@") === OWN,
  });
  return { words, log };
}

it("says whose message could not be decrypted, by kind only (ADR-0190)", () => {
  const { words, log } = watched();
  const err = new Error("No session record");
  log.error({ author: `${OWN.replace("@", ":0@")}`, messageType: "pkmsg", err }, RELEASE_LINES.decrypting);
  log.error({ author: "34611111111@s.whatsapp.net", messageType: "skmsg", err }, RELEASE_LINES.decrypting);
  log.error(
    { author: "90001@lid", messageType: "msg", err, isSessionRecordError: true },
    RELEASE_LINES.decrypting,
  );
  expect(words).toEqual([
    "undecrypted",
    "undecrypted_phone",
    "undecrypted",
    "undecrypted_group",
    "undecrypted",
    "undecrypted_direct",
    "undecrypted_session",
  ]);
  // Any other line is ignored.
  log.error({ author: OWN }, "something else");
  expect(words).toHaveLength(7);
});
