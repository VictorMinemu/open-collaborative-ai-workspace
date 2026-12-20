import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { closeFolderSession, FolderCloseChoices } from "./folder-stop";
import { sessionStatus } from "./status-fixture";

it("separates the current turn from ending server work and requires a distinct generation-specific discard confirmation", () => {
  const status = sessionStatus();
  const choices = (discard: boolean, pending = false, archive = false) =>
    renderToStaticMarkup(
      <FolderCloseChoices
        status={status}
        pending={pending}
        archive={archive}
        discarding={discard}
        onDiscarding={vi.fn()}
        onChoice={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
  for (const archiving of [false, true]) {
    const initial = choices(false, false, archiving);
    expect(initial).toContain("Return changes");
    expect(initial).toContain("Stop and discard");
    expect(initial).toContain("current turn");
    expect(initial).not.toContain("Confirm discard");
    const confirmation = choices(true, false, archiving);
    expect(confirmation).toContain("generation 7");
    expect(confirmation).toContain("will be lost");
    expect(confirmation).toContain("Confirm discard");
    expect(confirmation).toContain("Cancel");
    expect(confirmation).not.toContain("Return changes");
    if (archiving) expect(initial).toContain("archive");
  }
  expect(choices(false, true)).toContain("disabled");
  expect(choices(false, true)).toContain('role="status"');
});
it("addresses the exact generation and nullable session, never a normal turn Stop or a different result", async () => {
  const current = sessionStatus();
  const send = vi.fn(async (_url: string, _body: unknown) => ({ ok: true as const }));
  for (const status of [current, { ...current, sessionId: null, phase: "staged" as const }]) {
    for (const action of ["return", "discard"] as const) {
      await closeFolderSession(status, action, send);
      expect(send).toHaveBeenLastCalledWith(
        "/api/v1/local-folders/sessions/" + status.preparationId + "/close",
        {
          action,
          generation: 7,
          sessionId: status.sessionId,
        },
      );
    }
  }
  expect(send).toHaveBeenCalledTimes(4);
  send.mockRejectedValueOnce(Error("offline"));
  await expect(closeFolderSession(current, "return", send)).rejects.toThrow();
});
