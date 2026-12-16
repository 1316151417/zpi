import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:fs";
import { cp } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import electron from "electron";
import { build } from "tsup";
import { createServer } from "vite";
import { buildAppIcon } from "./app-icon.mjs";
import { cleanDesktopBuild, mainBuild, preloadBuild, visualizationBuild } from "./desktop-build.mjs";
import { stopDesktopProcess } from "./dev-process.ts";
import { prepareTerminal } from "./prepare-terminal.ts";

if (process.env.ZPI_TEST_SCOPE || process.env.ZPI_TEST_MODE || process.env.VITEST)
  throw new Error("Tests must use launchDesktop; the development launcher is interactive");

await cleanDesktopBuild();
await prepareTerminal();
await buildAppIcon();
await build({ ...visualizationBuild, watch: ["packages/desktop/src/visualization"] });
const assistant = process.argv.includes("--assistant");
const name = assistant ? "ZPI Assistant" : "ZPI Preview";
let executable = electron;
if (process.platform === "darwin") {
  // Use a dedicated development identity without modifying the installed Electron bundle.
  const bundle = resolve("node_modules/.cache/zpi-dev", `${name}.app`);
  await cp(resolve(dirname(electron), "../.."), bundle, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
  const plist = join(bundle, "Contents/Info.plist");
  for (const key of ["CFBundleName", "CFBundleDisplayName"]) {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${name}`, plist]);
  }
  if (assistant)
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      "Set :CFBundleIdentifier local.zpi.desktop.assistant",
      plist,
    ]);
  executable = join(bundle, "Contents/MacOS/Electron");
}
let child;
let shuttingDown = false;
const server = await createServer({
  configFile: "packages/desktop/vite.config.ts",
  ...(process.env.ZPI_DEV_PORT ? { server: { port: Number(process.env.ZPI_DEV_PORT) } } : {}),
  plugins: [
    {
      name: "zpi-development-window",
      transformIndexHtml(html) {
        return html.replace("<title>ZPI</title>", `<title>${name}</title>`);
      },
    },
  ],
});
await server.listen();
const devUrl = server.resolvedUrls?.local[0];
if (!devUrl) throw new Error("Vite did not expose a local URL");
await build({
  ...mainBuild,
  watch: [
    "packages/desktop/src/main",
    "packages/desktop/src/shared",
    "packages/desktop/src/preload",
    "packages/ai/src",
    "packages/agent/src",
    "packages/assistant/src",
    "packages/coding-agent/src",
    "packages/builtin-plugins/src",
    "packages/builtin-plugins/assets",
  ],
  onSuccess: async () => {
    if (shuttingDown) return;
    await build(preloadBuild);
    await stopDesktopProcess(child);
    if (shuttingDown) return;
    const env = { ...process.env, ZPI_DEV_URL: devUrl, ZPI_DEV_ASSISTANT: assistant ? "1" : "0" };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ZPI_NPM_LAUNCH;
    child = spawn(
      executable,
      [
        "--enable-source-maps",
        ...(process.env.ZPI_DEV_DEBUG === "1" ? ["--remote-debugging-port=0"] : []),
        "packages/desktop/dist/main/index.js",
      ],
      { stdio: "inherit", env },
    );
    console.log(`${name} Desktop started. Ctrl+C stops the app and development server.`);
  },
});
async function close() {
  if (shuttingDown) return;
  shuttingDown = true;
  let code = 0;
  try {
    await stopDesktopProcess(child);
  } catch (error) {
    console.error(error);
    code = 1;
  } finally {
    await server.close();
  }
  process.exit(code);
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
