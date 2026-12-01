import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { StateStore } from "../../packages/desktop/src/main/state-store.ts";
import { taskIndexDatabasePath } from "../../packages/desktop/src/main/task-index-store.ts";

const reference = resolve(process.argv[2]);
const output = join(resolve(process.argv[3]), "desktop");
mkdirSync(output, { recursive: true });
const probe = join(output, "reference-task-index.mjs");
await build({
  stdin: {
    resolveDir: reference,
    loader: "ts",
    contents: `
      import {TaskIndexRepo} from "./packages/services/src/session/taskIndexRepo.ts";
      const repo=new TaskIndexRepo();
      await repo.applyCliFacts({meta:{taskId:"parity-session",traceId:"zcode-parity-session",title:"Test title",
        createdAt:100,updatedAt:120,workspacePath:"/parity",mode:"build",provider:"glm",model:"test"},
        titleSource:"default",lastOutcome:"completed"});
      repo.close();
    `,
  },
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  alias: { "@zcode/session-control/contracts": join(reference, "packages/session-control/src/contract.ts") },
  external: ["electron", "sharp", "node-pty", "node:sqlite"],
  banner: {
    js: "import {createRequire as __load} from 'node:module';const require=__load(import.meta.url);",
  },
  outfile: probe,
  logLevel: "warning",
});
const zcodeDir = join(output, "zcode");
mkdirSync(zcodeDir, { recursive: true });
execFileSync(process.execPath, [probe], {
  env: {
    ...process.env,
    ZCODE_DATA_BASE_DIR: "",
    HOME: zcodeDir,
    USERPROFILE: zcodeDir,
    XDG_CONFIG_HOME: zcodeDir,
  },
  stdio: "inherit",
});
const shell = join(output, "zpi", "state.sqlite");
const state = new StateStore(shell, taskIndexDatabasePath(join(output, "zpi", ".zpi")));
state.upsertTask({
  id: "parity-session",
  title: "Test title",
  projectId: null,
  cwd: "/parity",
  createdAt: 100,
  updatedAt: 120,
  status: "completed",
  currentSelection: { provider: "glm", modelId: "test", reasoning: "none" },
});
state.close();
const expected = new DatabaseSync(join(zcodeDir, ".zcode", "v2", "tasks-index.sqlite"), { readOnly: true });
const actual = new DatabaseSync(join(output, "zpi", ".zpi", "v2", "tasks-index.sqlite"), { readOnly: true });
try {
  const schema = (db) =>
    db
      .prepare(
        "select type,name,sql from sqlite_master where sql is not null and name not like 'sqlite_%' order by name",
      )
      .all();
  const theirs = schema(expected);
  const ours = schema(actual);
  const retainedTables = [
    "hosts",
    "project_roots",
    "projects",
    "schema_migration",
    "task_group_admissions",
    "task_group_members",
    "task_group_view_node_orders",
    "task_groups",
    "tasks",
    "tasks_schema_migration",
  ];
  assert.deepEqual(
    ours.filter((obj) => obj.type === "table").map((obj) => obj.name),
    retainedTables,
  );
  const retainedIndexes = [
    "idx_projects_host_name",
    "idx_task_group_members_group_order",
    "idx_task_group_view_node_orders_order",
    "idx_tasks_host_task",
    "idx_tasks_host_worktree",
    "idx_tasks_project",
    "idx_tasks_workspace_archived_updated",
    "idx_tasks_workspace_pinned_updated",
  ];
  assert.deepEqual(
    ours.filter((obj) => obj.type === "index").map((obj) => obj.name),
    retainedIndexes,
  );
  for (const object of ours)
    assert.deepEqual(
      object,
      theirs.find((entry) => entry.name === object.name),
      object.name,
    );
  for (const query of [
    "SELECT * FROM task_group_admissions",
    "SELECT * FROM hosts",
    "PRAGMA foreign_key_check",
  ]) {
    assert.deepEqual(actual.prepare(query).all(), expected.prepare(query).all(), query);
  }
  const task = (db) => db.prepare("SELECT * FROM tasks WHERE task_id=?").get("parity-session");
  const oursRow = task(actual);
  const theirRow = task(expected);
  const oursMeta = JSON.parse(oursRow.meta_json);
  assert.equal(oursMeta.traceId, "zpi-parity-session");
  assert.equal(JSON.parse(theirRow.meta_json).traceId, "zcode-parity-session");
  oursRow.meta_json = JSON.stringify({ ...oursMeta, traceId: "zcode-parity-session" });
  assert.deepEqual(oursRow, theirRow);
  assert.equal(actual.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const retained = new Set(ours.map((obj) => obj.name));
  const report = {
    matchingSchemaObjects: ours.length,
    referenceSchemaObjects: theirs.length,
    retainedTables,
    omittedTables: theirs
      .filter((obj) => obj.type === "table" && !retained.has(obj.name))
      .map((obj) => obj.name),
    comparedTaskColumns: Object.keys(oursRow).length,
    productTracePrefixes: ["zpi-", "zcode-"],
  };
  writeFileSync(join(output, "comparison.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log("Desktop task index", report);
} finally {
  actual.close();
  expected.close();
}
