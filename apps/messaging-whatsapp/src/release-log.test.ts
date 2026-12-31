import type { PersonalTrace } from "@ocw/contracts";
import { expect, it } from "vitest";
import { RELEASE_LINES, releaseLog } from "./release-log";

const OWN = "34600000099@s.whatsapp.net";
function watched() {
  const words: PersonalTrace[] = [];
  const keys: unknown[] = [];
  const log = releaseLog({
    trace: (w) => void words.push(w),
    historyLost: () => {},
    fromPhone: () => false,
    own: (jid) => typeof jid === "string" && jid.replace(/:\d+@/, "@") === OWN,
    undecrypted: (key) => void keys.push(key),
  });
  return { words, keys, log };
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

it("hands the session the key of someone else's undecrypted message, never one from the member's own phone (ADR-0201)", () => {
  const { keys, log } = watched();
  const err = new Error("Bad MAC");
  const theirs = { remoteJid: "90031@lid", id: "3EB0AAAABBBBCCCC0001", fromMe: false };
  log.error(
    { key: { remoteJid: "90031@lid", id: "3EB0PHONE000000001" }, author: OWN, messageType: "pkmsg", err },
    RELEASE_LINES.decrypting,
  );
  log.error({ key: theirs, author: "90031@lid", messageType: "msg", err }, RELEASE_LINES.decrypting);
  expect(keys).toEqual([theirs]);
});
