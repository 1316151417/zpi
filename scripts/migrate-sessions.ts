import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { migrateSessionDirectory, openSessionDatabase, parseSessionLocator } from "@zpi-dev/coding-agent";
import { HistoryIndex } from "../packages/desktop/src/main/history-index.ts";
import { StateStore } from "../packages/desktop/src/main/state-store.ts";
import { acquireStorageLock, readActiveGeneration } from "../packages/desktop/src/main/storage-generation.ts";
import { loadTaskHistories } from "../packages/desktop/src/main/task-state.ts";
import { pruneImportedTranscriptIndexes } from "../packages/desktop/src/main/transcript-schema.ts";

const { values } = parseArgs({
  options: {
    "product-root": { type: "string" },
    "desktop-data": { type: "string", multiple: true },
    "session-dir": { type: "string", multiple: true },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  console.log("npm run migrate:sessions -- [--product-root PATH] [--session-dir PATH] [--desktop-data PATH]");
  process.exit(0);
}
const product = resolve(values["product-root"] ?? process.env.ZPI_DATA_DIR ?? join(homedir(), ".zpi"));
const dbPath = join(product, "cli", "db", "db.sqlite");
const errors: Error[] = [];
const catalogBackups: string[] = [];
let desktopVerified = 0;
let archivesVerified = 0;
function report(path: string, error: unknown) {
  if (error instanceof AggregateError) {
    for (const cause of error.errors) report(path, cause);
  } else errors.push(new Error(path + ": " + String(error)));
}
for (const directory of new Set([
  join(product, "agent", "sessions"),
  join(product, "sdk", "sessions"),
  ...(values["session-dir"] ?? []).map((p) => resolve(p)),
])) {
  try {
    archivesVerified += migrateSessionDirectory(directory, dbPath, report);
  } catch (error) {
    report(directory, error);
  }
}
function defaultDesktopDirectory() {
  if (values["product-root"]) return product;
  if (process.env.ZPI_DATA_DIR) return resolve(process.env.ZPI_DATA_DIR);
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "ZPI");
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "ZPI");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "ZPI");
}
async function backupLegacyCatalog(directory: string) {
  using catalog = new DatabaseSync(join(directory, "state.sqlite"), { readOnly: true });
  if (
    !catalog
      .prepare(
        "select 1 from tasks where deleted_at is null and json_extract(data,'$.sessionFile') not like 'sqlite:%' limit 1",
      )
      .get()
  )
    return;
  const generation = createHash("sha256").update(realpathSync(directory)).digest("hex").slice(0, 20);
  const archive = join(product, "backup", `session-jsonl-${generation}`);
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  const destination = join(archive, "state.sqlite");
  if (!existsSync(destination)) {
    const temporary = join(archive, `${randomUUID()}.tmp`);
    try {
      await backup(catalog, temporary);
      renameSync(temporary, destination);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  catalogBackups.push(destination);
}
async function migrateDesktop(root: string) {
  if (!existsSync(join(root, "active-generation.json"))) return;
  const unlock = acquireStorageLock(root);
  try {
    const storage = readActiveGeneration(root);
    if (!storage) throw new Error("Missing active generation");
    const directory = storage.directory;
    await backupLegacyCatalog(directory);
    const tasks = new StateStore(join(directory, "state.sqlite"), join(product, "v2", "tasks-index.sqlite"));
    try {
      using sessions = openSessionDatabase(dbPath);
      using projection = new DatabaseSync(join(directory, "history.sqlite"));
      tasks.bindSessionDatabase(dbPath);
      const pendingImports = tasks.pendingDesktopImports();
      await loadTaskHistories(
        tasks.listTasks(),
        async (task, { parentId, taskType }) => {
          if (!task.sessionFile) throw new Error("Missing transcript location");
          const locator = parseSessionLocator(task.sessionFile);
          if (
            locator &&
            (locator.sessionId !== task.id ||
              realpathSync(locator.dbPath) !== realpathSync(dbPath) ||
              !sessions.prepare("select 1 from session where id=?").get(task.id))
          )
            throw new Error("Invalid SQLite session locator");
          const path = locator
            ? task.sessionFile
            : isAbsolute(task.sessionFile)
              ? task.sessionFile
              : join(directory, task.sessionFile);
          const importPath = locator ? pendingImports.get(task.id) : realpathSync(path);
          if (importPath) {
            const index = new HistoryIndex(path, projection, undefined, false, sessions);
            try {
              await index.load(parentId, taskType, task.id, false, task.sideChatInheritance?.hiddenEndSeq);
              tasks.completeDesktopImport(task, index, importPath);
              if (!locator) tasks.upsertTask({ ...task, sessionFile: index.getFile() });
            } finally {
              index.close();
            }
          }
          desktopVerified++;
        },
        (task, error) => report(task.sessionFile ?? task.id, error),
      );
      pruneImportedTranscriptIndexes(projection, sessions);
    } finally {
      tasks.close();
    }
  } finally {
    unlock();
  }
}
for (const root of new Set((values["desktop-data"] ?? [defaultDesktopDirectory()]).map((p) => resolve(p)))) {
  try {
    await migrateDesktop(root);
  } catch (error) {
    report(root, error);
  }
}
console.log(
  JSON.stringify(
    {
      database: dbPath,
      archivesVerified,
      desktopVerified,
      catalogBackups,
      errors: errors.map((e) => e.message),
    },
    null,
    2,
  ),
);
if (errors.length) process.exitCode = 1;
