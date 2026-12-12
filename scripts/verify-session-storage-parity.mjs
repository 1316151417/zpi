// node scripts/verify-session-storage-parity.mjs /path/to/ZCode
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  continued,
  pageInputs,
  parentId,
  prompts,
  toolInput,
  toolOutput,
} from "./session-storage-parity/scenario.mjs";

if (!process.argv[2]) throw new Error("Pass the path to the ZCode checkout");
const reference = resolve(process.argv[2]);
const root = dirname(import.meta.dirname);
const output = mkdtempSync(join(tmpdir(), "zpi-session-storage-parity-"));
console.log("Evidence directory", output);

function execute(project, phase, extra = []) {
  const home = join(output, project);
  mkdirSync(home, { recursive: true });
  const args = [
    join(import.meta.dirname, "session-storage-parity", `${project}.mjs`),
    ...(project === "desktop" ? [reference] : [phase]),
    ...(project === "zcode" ? [reference] : []),
    ...extra,
  ];
  if (project !== "zcode") args.unshift("--conditions=zpi-source", "--import", "tsx");
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      ZPI_DATA_DIR: join(home, ".zpi"),
      ZCODE_STORAGE_DIR: join(home, "storage"),
    },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  if (phase.startsWith("crash"))
    assert.equal(result.signal, "SIGKILL", `${project} must terminate inside its write transaction`);
  else assert.equal(result.status, 0, `${project} ${phase}`);
}

function inspect(meta) {
  assert.deepEqual(meta.pageTexts, pageInputs);
  for (const phase of ["firstModel", "tool", "compacting"]) assert(meta.checkpoints[phase], phase);
  const db = new DatabaseSync(meta.dbPath, { readOnly: true });
  try {
    const read = (sql, ...args) => db.prepare(sql).all(...args);
    const get = (sql, ...args) => db.prepare(sql).get(...args);
    assert.equal(get("pragma integrity_check").integrity_check, "ok");
    assert.deepEqual(read("pragma foreign_key_check"), []);
    const schema = read("select type,name,sql from sqlite_schema order by type,name");
    const migrations = read("select id,app_version,checksum from schema_migration order by id");
    const ordered = read(
      `select m.id, m.sequence as mseq, json_extract(m.data,'$.semantics.kind') as kind,
      p.sequence as pseq, json_extract(p.data,'$.type') as type, json_extract(p.data,'$.text') as text
      from message m join part p on p.message_id=m.id where m.session_id=? order by m.sequence,p.sequence`,
      parentId,
    );
    const inputTexts = ordered
      .filter((r) => r.kind === "user_prompt" && r.type === "text")
      .map((r) => r.text);
    assert.deepEqual(inputTexts, [...prompts, continued]);
    const blocks = Object.values(
      Object.groupBy(
        ordered.filter((r) => r.kind === "assistant_response"),
        (r) => r.id,
      ),
    ).map((rows) => rows.map((r) => [r.pseq, r.type]));
    const summaries = ordered
      .filter((r) => ["timeline_event", "compact_summary"].includes(r.kind))
      .map((r) => [r.kind, r.pseq, r.type]);
    const tool = JSON.parse(
      get("select data from part where session_id=? and json_extract(data,'$.type')='tool'", parentId).data,
    );
    assert.deepEqual(tool.state.input, toolInput);
    assert.equal(tool.state.output, toolOutput);
    assert.equal(tool.state.status, "completed");
    const fork = get("select parent_id, task_type, title from session where id=?", meta.child);
    assert.equal(fork.parent_id, parentId);
    assert.equal(fork.task_type, "fork");
    assert.notEqual(
      get(
        "select json_extract(data,'$.callID') id from part where session_id=? and json_extract(data,'$.type')='tool'",
        meta.child,
      ).id,
      tool.callID,
    );
    assert.equal(
      get(
        `select count(*) n from message m where session_id=? and json_extract(data,'$.role')='assistant'
      and not exists(select 1 from message p where p.session_id=m.session_id and p.id=json_extract(m.data,'$.parentID'))`,
        meta.child,
      ).n,
      0,
    );
    const ledger = read(
      `select i.status,i.admitted_sequence,i.promoted_sequence,i.delivery,p.session_id
      from session_input i left join message p on p.id=i.promoted_message_id
      where i.session_id=? and json_extract(i.payload,'$.text')=?`,
      parentId,
      "parity queued",
    );
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].status, "promoted");
    assert.equal(ledger[0].session_id, parentId);
    const counts = Object.fromEntries(
      ["session", "message", "part", "session_entry", "session_input"].map((t) => [
        t,
        get(`select count(*) n from ${t}`).n,
      ]),
    );
    return {
      schema,
      migrations,
      blocks,
      summaries,
      ledger,
      counts,
      fork,
      checkpoints: meta.checkpoints,
      pageCount: meta.pageCount,
      entryTypes: read(
        "select type,count(*) n from session_entry where session_id=? group by type",
        parentId,
      ),
      parentKinds: read(
        "select json_extract(data,'$.semantics.kind') kind,count(*) n from message where session_id=? group by kind",
        parentId,
      ),
    };
  } finally {
    db.close();
  }
}

const tables = [
  "session",
  "message",
  "part",
  "session_entry",
  "session_input",
  "local_setting",
  "schema_migration",
];
const retained = new Set([
  ...tables,
  ...tables.map((name) => `sqlite_autoindex_${name}_1`),
  "session_parent_idx",
  "message_session_sequence_idx",
  "part_message_sequence_idx",
  "part_session_idx",
  "session_entry_session_idx",
  "session_entry_session_type_idx",
  "session_input_session_admitted_idx",
  "session_input_session_status_idx",
  "message_sequence_autofill",
  "part_sequence_autofill",
]);
function interruptedUsers(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(`select count(*) n from message m where m.session_id=? and json_extract(m.data,'$.semantics.kind')='user_prompt'
      and not exists(select 1 from part p where p.message_id=m.id)`)
      .get(parentId).n;
  } finally {
    db.close();
  }
}
const results = {};
for (const project of ["zcode", "zpi"]) {
  execute(project, "write", [output]);
  execute(project, "resume", [output]);
  const meta = JSON.parse(readFileSync(join(output, `${project}-live.json`), "utf8"));
  const snapshot = inspect(meta);
  execute(project, "crash", [output]);
  assert.deepEqual(inspect(meta), snapshot, `${project} left a partial fork`);
  execute(project, "crash-user", [output]);
  const pending = interruptedUsers(meta.dbPath);
  let legacyPending;
  if (project === "zpi") {
    // Since 0.4.8 a string and its only part must roll back together.
    assert.equal(pending, 0);
    assert.deepEqual(inspect(meta), snapshot, "zpi left a partial user input");
    execute(project, "crash-legacy-user", [output]);
    legacyPending = interruptedUsers(meta.dbPath);
  }
  execute(project, "recover-user", [output]);
  if (project === "zpi") assert.equal(interruptedUsers(meta.dbPath), 0);
  results[project] = {
    interruptedUsersWithoutParts: pending,
    legacyInterruptedUsersWithoutParts: legacyPending,
    subagent: JSON.parse(readFileSync(join(output, `${project}-subagent.json`), "utf8")),
    ...snapshot,
    upgrade: JSON.parse(readFileSync(join(output, `${project}-upgrade.json`), "utf8")),
  };
}
assert.equal(results.zcode.interruptedUsersWithoutParts, 1);
assert.equal(results.zpi.legacyInterruptedUsersWithoutParts, results.zcode.interruptedUsersWithoutParts);
assert.deepEqual(results.zpi.subagent.conversation, results.zcode.subagent.conversation);
assert.deepEqual(results.zpi.subagent.session, results.zcode.subagent.session);
assert.deepEqual(results.zpi.fork, results.zcode.fork);
const factsConsumedBySdk = ["runtime/model_selection", "runtime/prompt_snapshot"];
assert.deepEqual(
  results.zpi.entryTypes.filter((row) => !row.type.startsWith("zpi/")).map((row) => row.type),
  factsConsumedBySdk,
);
assert.deepEqual(
  results.zpi.entryTypes.filter((row) => factsConsumedBySdk.includes(row.type)),
  results.zcode.entryTypes.filter((row) => factsConsumedBySdk.includes(row.type)),
);
const referenceSchema = results.zcode.schema.filter((row) => retained.has(row.name));
assert.deepEqual(referenceSchema.map((r) => r.name).sort(), [...retained].sort());
assert.deepEqual(
  results.zpi.schema,
  referenceSchema,
  "All retained DDL must match. Unexpected or missing objects fail.",
);
const omitted = results.zcode.schema.filter((row) => !retained.has(row.name)).map((row) => row.name);
assert.deepEqual(
  results.zpi.migrations.map((row) => row.id),
  ["0001_zpi_sessions", "0002_zpi_sequence_guards"],
);
for (const row of results.zpi.migrations) assert.match(row.checksum, /^[0-9a-f]{64}$/);
for (const key of ["blocks", "summaries", "ledger", "checkpoints"]) {
  assert.deepEqual(results.zpi[key], results.zcode[key], key);
}

const legacyDir = join(output, "legacy");
mkdirSync(legacyDir);
const original = fileURLToPath(
  new URL("../packages/coding-agent/test/fixtures/legacy-parity.jsonl", import.meta.url),
);
const input = join(legacyDir, "legacy-parity.jsonl");
copyFileSync(original, input);
execute("migrate", "crash", [input]);
const migrationRows = () => {
  const db = new DatabaseSync(join(legacyDir, "db", "db.sqlite"), { readOnly: true });
  try {
    return Object.fromEntries(
      ["session", "part", "message", "session_entry", "local_setting"].map((t) => [
        t,
        db.prepare(`select * from ${t} order by rowid`).all(),
      ]),
    );
  } finally {
    db.close();
  }
};
const interruptedImport = migrationRows();
assert.equal(interruptedImport.session.length, 0);
assert(interruptedImport.local_setting.every((row) => row.namespace !== "zpi.jsonl_import"));
execute("migrate", "resume", [input]);
const imported = migrationRows();
execute("migrate", "resume", [input]);
assert.deepEqual(migrationRows(), imported);
assert.deepEqual(readFileSync(input), readFileSync(original));
const entryCount = imported.session_entry.filter((row) => row.type.startsWith("zpi/transcript/")).length;
execute("desktop", "compare", [output]);
const desktop = JSON.parse(readFileSync(join(output, "desktop", "comparison.json"), "utf8"));
const commit = execFileSync("git", ["-C", reference, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
writeFileSync(
  join(output, "comparison.json"),
  JSON.stringify(
    { commit, omitted, desktop, legacy: { entryCount, crash: "SIGKILL", replay: "unchanged" }, results },
    null,
    2,
  ),
);
console.log(
  "Matched retained SQLite DDL, ordered assistant blocks, compact markers, queued promotion and fork rollback.",
);
console.log("See comparison.json for runtime-specific row kinds, checkpoints and paging.");
