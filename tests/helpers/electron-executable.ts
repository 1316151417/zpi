import { execFileSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { extractFile, listPackage } from "@electron/asar";
import { automationContract } from "./desktop-isolation.ts";

const require = createRequire(import.meta.url);
const packagedSource = () => process.env.ZPI_TEST_PACKAGED_APP || resolve("release/mac-arm64/ZPI.app");

// Electron can display a native startup error before the isolation code runs if a
// statically imported dependency is missing. Check the archive before spawning it.
export function checkPackagedEntry(archive: string) {
  if (!extractFile(archive, "packages/desktop/dist/main/index.js").includes(automationContract))
    throw new Error("Packaged app lacks the current automation contract; rebuild the package first");
  const files = new Set(listPackage(archive, { isPack: false }));
  const sharp = JSON.parse(extractFile(archive, "node_modules/sharp/package.json").toString());
  const native = [`@img/sharp-darwin-${process.arch}`, `@img/sharp-libvips-darwin-${process.arch}`];
  for (const name of [
    ...Object.keys(sharp.dependencies),
    ...native.filter((key) => sharp.optionalDependencies?.[key]),
  ]) {
    const manifest = `/node_modules/${name}/package.json`;
    if (!files.has(manifest) && !files.has(`/node_modules/sharp${manifest}`))
      throw new Error(`Incomplete packaged app: missing sharp dependency ${name}. Run npm ci and rebuild.`);
  }
}

async function copyBundle(source: string, dir: string, background: boolean) {
  const bundle = join(dir, basename(source));
  await cp(source, bundle, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
  if (background)
    execFileSync("/usr/bin/plutil", [
      "-replace",
      "LSUIElement",
      "-bool",
      "YES",
      join(bundle, "Contents/Info.plist"),
    ]);
  return bundle;
}

/** Workers share the application binaries. Each launch still gets a private profile and process tree. */
export default async function setupBackgroundApps() {
  if (process.platform !== "darwin" || process.env.ZPI_TEST_BACKGROUND_APPS) return;
  const dir = await mkdtemp(join(tmpdir(), "zpi-test-apps-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await copyBundle(resolve(dirname(require("electron")), "../.."), dir, true);
    const packaged = packagedSource();
    if (existsSync(packaged)) await copyBundle(packaged, dir, true);
    process.env.ZPI_TEST_BACKGROUND_APPS = dir;
  } catch (error) {
    await cleanup();
    throw error;
  }
  return async () => {
    delete process.env.ZPI_TEST_BACKGROUND_APPS;
    await cleanup();
  };
}
export async function electronExecutable(dir: string, main: string, packaged: boolean, interactive: boolean) {
  let executablePath: string | undefined;
  let args = [main];
  if (packaged) {
    if (process.platform !== "darwin") throw new Error("Packaged tests currently require a macOS .app");
    const source = packagedSource();
    const shared = !interactive && process.env.ZPI_TEST_BACKGROUND_APPS;
    const bundle = shared ? join(shared, basename(source)) : await copyBundle(source, dir, !interactive);
    checkPackagedEntry(join(bundle, "Contents/Resources/app.asar"));
    executablePath = join(bundle, "Contents/MacOS", basename(source, ".app"));
    args = [];
  } else {
    if (!(await readFile(main, "utf8")).includes(automationContract))
      throw new Error("Electron entry lacks the current automation contract; run npm run build first");
    if (process.platform === "darwin" && !interactive) {
      const source = require("electron") as string;
      const shared = process.env.ZPI_TEST_BACKGROUND_APPS;
      const bundle = shared
        ? join(shared, "Electron.app")
        : await copyBundle(resolve(dirname(source), "../.."), dir, true);
      executablePath = join(bundle, "Contents/MacOS/Electron");
      // Playwright normally adds this loader only when executablePath is omitted.
      const loader = join(
        dirname(require.resolve("playwright-core/package.json")),
        "lib/server/electron/loader.js",
      );
      args = ["-r", loader, main];
    }
  }
  return { args, ...(executablePath ? { executablePath } : {}) };
}
