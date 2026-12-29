import { describe, expect, it } from "vitest";
import { mayChange } from "./approval-actions";

describe("mayChange (ADR-0166): what never runs on an account nobody named", () => {
  it.each([
    "CREATE_LIST",
    "ADD_TO_LIST",
    "MARK_AS_READ",
    "SEARCH_AND_ARCHIVE",
    "UPDATE_READ_STATUS",
    "OUTLOOK_SEND_EMAIL",
  ])("%s changes something, whatever the catalog says", (tool) => {
    expect(mayChange(tool, false)).toBe(true);
    expect(mayChange(tool, true)).toBe(true);
  });

  it.each(["OUTLOOK_FETCH_EMAILS", "GMAIL_GET_PROFILE", "searchMessages", "whoami"])(
    "%s is a read only when the catalog marks it so",
    (tool) => {
      expect(mayChange(tool, true)).toBe(false);
      expect(mayChange(tool, false)).toBe(true);
    },
  );
});
