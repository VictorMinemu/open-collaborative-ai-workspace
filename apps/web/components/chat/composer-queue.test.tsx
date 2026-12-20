import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Composer, composerHint, composerKeyAction } from "./composer";

it("composerKeyAction maps Enter to submit, Shift to newline and explicit steer aliases only in a bot composer", () => {
  const enter = { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false };
  expect(composerKeyAction(enter, { steer: true })).toBe("submit");
  expect(composerKeyAction({ ...enter, shiftKey: true }, { steer: true })).toBe("newline");
  for (const key of ["metaKey", "ctrlKey"])
    for (const shiftKey of [false, true]) {
      const e = { ...enter, [key]: true, shiftKey };
      expect(composerKeyAction(e, { steer: true })).toBe("steer");
      expect(composerKeyAction(e, { steer: false })).toBe("submit");
      expect(composerKeyAction({ ...e, isComposing: true }, { steer: true })).toBeNull();
    }
  expect(composerKeyAction({ ...enter, key: " " }, { steer: true })).toBeNull();
});
it("names the platform shortcut and keeps other chat controls opt in", () => {
  expect(composerHint("queue", "steer", true)).toContain("⌘Enter to steer into the current answer");
  expect(composerHint("queue", "run_next", false)).toContain("Ctrl+Enter to run it next");
  const markup = (props: Partial<React.ComponentProps<typeof Composer>>) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <Composer placeholder="Message" candidates={[]} onSend={() => {}} {...props} />
      </QueryClientProvider>,
    );
  expect(markup({})).toContain('aria-label="Send message"');
  expect(markup({})).not.toContain("composer-hint");
  const queue = markup({ mode: "queue", controls: <span>Model</span>, contextTray: <span>Attached</span> });
  expect(queue.match(/<textarea[^>]+>/)?.[0]).toContain("basis-full");
  expect(queue.match(/<textarea[^>]+>/)?.[0]).not.toContain("flex-1");
  for (const part of [
    "Add to queue",
    "composer-queue",
    "chat-controls",
    "composer-hint",
    "Attached",
    "Model",
  ])
    expect(queue).toContain(part);
});
