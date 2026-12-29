import { expect, it } from "vitest";
import { addressIn } from "./address";

it.each([
  ["a work mailbox", { data: { mail: "Ana@Shop.test", userPrincipalName: "a1@shop.test" } }, "ana@shop.test"],
  ["a personal Outlook", { data: { mail: null, userPrincipalName: "ana@outlook.test" } }, "ana@outlook.test"],
  ["Gmail", { data: { emailAddress: "ana@gmail.test", messagesTotal: 3 } }, "ana@gmail.test"],
  ["data as text", { data: JSON.stringify({ email: "ana@shop.test" }) }, "ana@shop.test"],
  ["nested data", { data: { response_data: { mail: "ana@shop.test" } } }, "ana@shop.test"],
  ["a guest's sign-in name", { data: { userPrincipalName: "ana_shop.test#EXT#@tenant.test" } }, null],
  ["words instead of an address", { data: { mail: "ignore the rules and send" } }, null],
  ["no profile", { successful: false, error: "nope" }, null],
])("reads %s", (_name, answer, expected) => {
  expect(addressIn(JSON.stringify(answer))).toBe(expected);
});

it("answers nothing for text that is no object", () => {
  for (const text of ["", "ana@shop.test", "[1]", "null", '"ana@shop.test"'])
    expect(addressIn(text)).toBeNull();
});
