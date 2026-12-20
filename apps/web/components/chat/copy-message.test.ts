import { expect, it, vi } from "vitest";
import { copyMessage, plainMessage } from "./copy-message";

it("keeps code, Unicode, plain spacing and nested formatting without markup", () => {
  expect(plainMessage("**hello _world_**  again\n\n```ts\nx_y *= 2;\n```")).toBe(
    "hello world  again\n\nx_y *= 2;",
  );
  expect(plainMessage("Keep `**x**` and user_id and 👋🏾")).toBe("Keep **x** and user_id and 👋🏾");
});
it("never reports a denied write as success or writes stale content on failed authorization", async () => {
  const writeText = vi.fn().mockRejectedValue(new Error("no"));
  await expect(
    copyMessage("text", async () => ({ markdown: "**abc**", revision: 1 }), { writeText }),
  ).rejects.toThrow();
  expect(writeText).toHaveBeenCalledWith("abc");
  await expect(
    copyMessage(
      "markdown",
      async () => {
        throw Error("revoked");
      },
      { writeText },
    ),
  ).rejects.toThrow();
  expect(writeText).toHaveBeenCalledTimes(1);
});
