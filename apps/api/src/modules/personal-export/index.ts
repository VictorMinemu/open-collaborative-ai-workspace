import type { ApiModule, App, Core } from "../../core";
import { runExportSweep } from "./cleanup";
import type { ExportDeps } from "./context";
import { registerDownload } from "./download";
import { registerExportRoutes } from "./routes";
import { buildExport } from "./worker";

export function createPersonalExportModule(core: Core, deps: ExportDeps): ApiModule {
  return {
    name: "personal-export",
    register(app: App) {
      registerExportRoutes(app, core, deps);
      registerDownload(app, core, deps);
      core.jobs.work("personal_export.sweep", async () => {
        await runExportSweep(core, deps.storage);
      });
      core.jobs.schedule("personal_export.sweep", "* * * * *");
      core.jobs.work("personal_export.build", async (ticket) => {
        await buildExport(core, deps, ticket);
      });
    },
  };
}
