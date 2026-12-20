// Disposable smoke bundle only. The real daemon keeps ownership, device,
// checkout, claim, receipt and file checks. No OS application is consulted.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Daemon as SupervisedDaemon } from "../../../local-runtime/src/daemon.js";

const marker = "OCW_TEST_ONLY_SESSION_EDITOR_V1";
export const Daemon = {
  create(options) {
    const { home } = options;
    if (
      !home ||
      process.env.OCW_RUNTIME_FAKE !== "1" ||
      process.env.OCW_RUNTIME_HOST !== "desktop" ||
      process.env.OCW_DESKTOP_SUPERVISED !== "2" ||
      readFileSync(join(home, "editor-smoke"), "utf8") !== marker
    )
      throw Error("Missing isolated editor fixture");
    const identities = new Map([
      ["vscode", Symbol()],
      ["cursor", Symbol()],
    ]);
    const current = () => !existsSync(join(home, "editor-unavailable"));
    return SupervisedDaemon.create({
      ...options,
      editorQualifier: async (editor, signal) => {
        const identity = identities.get(editor);
        if (!identity || signal.aborted || !current()) return null;
        return {
          application: editor,
          scheme: editor,
          identity,
          current,
          async open(args) {
            if (signal.aborted || !current() || args.length !== 1) return false;
            const fingerprint = createHash("sha256").update(args[0]).digest("hex");
            appendFileSync(join(home, "editor-dispatches"), `${fingerprint}\n`, { mode: 0o600 });
            return true;
          },
        };
      },
    });
  },
};
