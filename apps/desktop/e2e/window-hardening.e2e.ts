// Development-only observation of the shipped preference factory and preloads.
// This harness neither loads the application entry nor qualifies an install.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ElectronApplication, _electron as electron, expect, test } from "@playwright/test";
import { build } from "esbuild";

const bridges = {
  onboarding: ["ocwOnboarding"],
  offline: [],
  login: ["ocwWorkspace"],
  main: ["ocwDesktop", "ocwRoutes", "ocwWorkspace"],
  quick: ["ocwQuick", "ocwRoutes", "ocwWorkspace"],
  chat: ["ocwRoutes", "ocwWorkspace"],
  file: ["ocwRoutes", "ocwWorkspace"],
};
const harness = `
const {app,BrowserWindow,session}=require("electron");
const {join}=require("node:path");
const {hardenedPreferences,installedPreferences,installGlobalGuards}=require("./security.cjs");
if(app.isPackaged || app.commandLine.hasSwitch("no-sandbox")) throw Error("Expected a sandboxed development run");
app.setPath("userData",join(__dirname,"profile"));
const windows=[];
app.whenReady().then(async()=>{
 installGlobalGuards(app,()=>null);
 const preloads=join(__dirname,"preload");
 for(const role of ["onboarding","offline","login","main","quick","chat","file"]){
   const prefs=role==="onboarding"?hardenedPreferences(join(preloads,"onboarding.cjs")):
     installedPreferences(role,preloads,session.fromPartition("fixture-"+role,{cache:false}));
   const win=new BrowserWindow({show:false,webPreferences:prefs});
   windows.push(win);
   win.webContents.session.webRequest.onBeforeRequest((req,done)=>done({cancel:!req.url.startsWith("file:")}));
   await win.loadFile(join(__dirname,role+".html"));
 }
}).catch(()=>app.exit(1));
`;

/** The installed workspace window's own guards on a real page, with only shell.openExternal and the member replaced. */
const handoff = `
const {app,BrowserWindow,protocol,session,shell}=require("electron");
const {join}=require("node:path");
const {guardInstalledFrames,installedActions,installedPreferences}=require("./security.cjs");
app.setPath("userData",join(__dirname,"profile"));
globalThis.opened=[];
shell.openExternal=async(url)=>void globalThis.opened.push(url);
protocol.registerSchemesAsPrivileged([{scheme:"ocw-app",privileges:{standard:true,secure:true}}]);
app.whenReady().then(async()=>{
 const ses=session.fromPartition("handoff",{cache:false});
 ses.protocol.handle("ocw-app",()=>new Response("<title>workspace</title>",{headers:{"content-type":"text/html","content-security-policy":"default-src 'none'; frame-src https:"}}));
 const win=new BrowserWindow({show:false,webPreferences:installedPreferences("offline","",ses)});
 guardInstalledFrames(win.webContents,()=>true);
 installedActions(win.webContents,"main",()=>()=>true);
 await win.loadURL("ocw-app://workspace/login");
 globalThis.ready=true;
}).catch(()=>app.exit(1));
`;

test("a sign-in page opens in the system browser and the workspace stays where it is", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-handoff-")));
  let application: ElectronApplication | undefined;
  try {
    mkdirSync(join(root, "profile"), { mode: 0o700 });
    writeFileSync(join(root, "index.cjs"), handoff);
    await build({
      absWorkingDir: dirname(dirname(fileURLToPath(import.meta.url))),
      entryPoints: { security: "src/main/security.ts" },
      outdir: root,
      outExtension: { ".js": ".cjs" },
      bundle: true,
      external: ["electron"],
      format: "cjs",
      platform: "node",
      logLevel: "silent",
    });
    const app = await electron.launch({
      cwd: root,
      chromiumSandbox: true,
      args: [...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), join(root, "index.cjs")],
    });
    application = app;
    const state = () =>
      app.evaluate(({ BrowserWindow }) => {
        const { ready, opened } = globalThis as unknown as { ready?: boolean; opened: string[] };
        return { ready, opened, url: BrowserWindow.getAllWindows()[0]?.webContents.getURL() };
      });
    await expect.poll(async () => (await state()).ready).toBe(true);
    const run = (script: string) =>
      app.evaluate(async ({ BrowserWindow }, code) => {
        await BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(`${code};0`);
      }, script);
    const urls = ["https://accounts.invalid/authorize?state=1", "https://accounts.invalid/authorize?state=2"];
    // A child frame can never cause one, and does not end the workspace either.
    await run(
      `{const f=document.createElement("iframe");f.src="https://frame.invalid/";document.body.append(f)}`,
    );
    await run(`location.assign("file:///etc/hosts")`);
    for (const [index, url] of urls.entries()) {
      await run(`location.assign(${JSON.stringify(url)})`);
      await expect.poll(async () => (await state()).opened).toEqual(urls.slice(0, index + 1));
    }
    expect((await state()).url).toBe("ocw-app://workspace/login");
  } finally {
    try {
      await application?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

test("development windows use the installed role preferences and the approved local bridges", async () => {
  if (
    process.env.OCW_RELEASE_BUILD ||
    process.env.OCW_PACKAGE_TEST_ROOT ||
    process.env.ELECTRON_OVERRIDE_DIST_PATH
  )
    throw new Error("Requires the development Electron runner");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-window-")));
  let application: ElectronApplication | undefined;
  try {
    const desktop = dirname(dirname(fileURLToPath(import.meta.url)));
    mkdirSync(join(root, "profile"), { mode: 0o700 });
    writeFileSync(join(root, "index.cjs"), harness);
    for (const role of Object.keys(bridges))
      writeFileSync(
        join(root, `${role}.html`),
        `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><title>${role}</title>`,
      );
    await build({
      absWorkingDir: desktop,
      entryPoints: {
        security: "src/main/security.ts",
        "preload/onboarding": "src/preload/onboarding.ts",
        "preload/main": "src/preload/main.ts",
        "preload/quick": "src/preload/quick.ts",
        "preload/workspace": "src/preload/workspace.ts",
      },
      outdir: root,
      outExtension: { ".js": ".cjs" },
      bundle: true,
      external: ["electron"],
      format: "cjs",
      platform: "node",
      logLevel: "silent",
    });
    const env: Record<string, string> = {
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
    };
    for (const name of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SystemRoot", "COMSPEC"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    const app = await electron.launch({
      cwd: root,
      chromiumSandbox: true,
      env,
      args: [...(process.platform === "darwin" ? ["--use-mock-keychain"] : []), join(root, "index.cjs")],
    });
    application = app;
    await expect.poll(() => app.windows().length).toBe(Object.keys(bridges).length);
    await expect
      .poll(() =>
        app.evaluate(({ app, BrowserWindow }) => {
          const metrics = app.getAppMetrics();
          return (
            !app.isPackaged &&
            BrowserWindow.getAllWindows().every((win) => {
              const contents = win.webContents;
              const processInfo = metrics.find((item) => item.pid === contents.getOSProcessId());
              return (
                !!processInfo &&
                (process.platform === "linux" || processInfo.sandboxed === true) &&
                !contents.isDevToolsOpened() &&
                !contents.isLoadingMainFrame() &&
                contents.getURL().startsWith("file:")
              );
            })
          );
        }),
      )
      .toBe(true);
    const seen = [];
    for (const page of app.windows()) {
      const role = (await page.title()) as keyof typeof bridges;
      expect(Object.hasOwn(bridges, role)).toBe(true);
      const result = await page.evaluate(() => ({
        isolated: !("process" in window) && !("require" in window) && !("ipcRenderer" in window),
        bridges: Object.getOwnPropertyNames(window)
          .filter((key) => key.startsWith("ocw"))
          .sort(),
      }));
      expect(result).toEqual({ isolated: true, bridges: bridges[role] });
      seen.push(role);
    }
    expect(seen.sort()).toEqual(Object.keys(bridges).sort());
  } finally {
    try {
      await application?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
