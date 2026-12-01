// Adapted from ZCode's packages/shared/src/sqlite-migrations/backup-volumes.ts.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export function discoverBackupVolumes(): string[] {
  let roots: string[] = [];
  if (process.platform === "win32") {
    roots = Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index) + ":\\");
  } else if (process.platform === "darwin" && existsSync("/Volumes")) {
    roots = readdirSync("/Volumes").map((name) => join("/Volumes", name));
  } else if (existsSync("/proc/self/mountinfo")) {
    roots = readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .map((line) =>
        (line.split(" ")[4] ?? "").replace(/\\([0-7]{3})/g, (_, n: string) =>
          String.fromCharCode(parseInt(n, 8)),
        ),
      )
      .filter((path) => /^\/(?:mnt|media|run\/media)\//.test(path));
  }
  return [...new Set(roots)]
    .filter((root) => statSync(root, { throwIfNoEntry: false })?.isDirectory())
    .map((root) => join(root, ".zpi-migration-backups"));
}
