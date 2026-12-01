import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openSessionDatabase,
  parseSessionLocator,
  SessionManager,
  SqliteTranscriptStore,
  sdkChildSessionId,
  sessionLocator,
} from "@zpi-dev/coding-agent";
import { afterEach, expect, it } from "vitest";
import { HistoryIndex } from "../src/main/history-index.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { StateStore } from "../src/main/state-store.ts";
import { SettingsStore } from "../src/main/storage.ts";
import { openStorageGeneration } from "../src/main/storage-generation.ts";
import { ensureTranscriptSchema } from "../src/main/transcript-schema.ts";

const workspace = resolve(import.meta.dirname, "../../..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function archive(id: string, version = 1) {
  const timestamp = "2025-10-03T01:02:03.000Z";
  const header = {
    type: "session",
    format: "zpi",
    id,
    version,
    cwd: "/fixture",
    timestamp,
    ...(version === 2 && { generation: "original" }),
  };
  const entry = {
    type: "message",
    id: `${id}-entry`,
    parentId: null,
    timestamp,
    message: { role: "user", content: `original text of ${id}`, timestamp: 1 },
    ...(version === 2 && { seq: 1 }),
  };
  if (version === 2) {
    const start = {
      type: "run",
      id: "run-start",
      timestamp,
      parentId: null,
      seq: 1,
      fact: {
        phase: "start",
        runId: "example",
        text: "visible archived turn",
        modelConfig: { provider: "run-provider", modelId: "run-model" },
        thinkingLevel: "medium",
      },
    };
    const end = {
      type: "run",
      id: "run-end",
      timestamp,
      parentId: entry.id,
      seq: 3,
      fact: { phase: "end", runId: "example", status: "aborted" },
    };
    return (
      [header, start, { ...entry, seq: 2, parentId: start.id }, end]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n"
    );
  }
  return `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
}

function runMigration(home: string, product: string, desktop: string, expectedStatus: number) {
  const result = spawnSync(
    process.execPath,
    [
      "--conditions=development",
      "--import=tsx",
      "scripts/migrate-sessions.ts",
      "--product-root",
      product,
      "--desktop-data",
      desktop,
    ],
    {
      cwd: workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home, ZPI_DATA_DIR: desktop },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(expectedStatus);
  return JSON.parse(result.stdout) as {
    database: string;
    archivesVerified: number;
    desktopVerified: number;
    catalogBackups: string[];
    errors: string[];
  };
}

it.each(["desktop", "command"])(
  "%s restores older parents before newer legacy forks and isolates broken lineages",
  async (entrypoint) => {
    const home = mkdtempSync(join(tmpdir(), "zpi-fork-import-"));
    roots.push(home);
    const desktop = join(home, "profile");
    const generation = openStorageGeneration(desktop, (dir) => {
      const state = new StateStore(join(dir, "state.sqlite"));
      try {
        for (const [id, parent, updatedAt] of [
          ["parent", null, 1],
          ["fork", "parent", 2],
          ["grandchild", "fork", 3],
          ["cycle-a", "cycle-b", 4],
          ["cycle-b", "cycle-a", 5],
          ["damaged", null, 6],
          ["dependent", "damaged", 7],
          ["native", "damaged", 0],
        ] as const) {
          const sessionFile =
            id === "native" ? sessionLocator(join(dir, "cli", "db", "db.sqlite"), id) : `${id}.jsonl`;
          state.upsertTask({
            id,
            cwd: dir,
            projectId: null,
            createdAt: 1,
            updatedAt,
            sessionFile,
            title: id === "parent" ? "Saved title" : id,
            ...(parent ? { fork: { sessionId: parent, runId: "example" } } : { titleState: "manual" }),
          });
          if (id !== "native")
            writeFileSync(join(dir, sessionFile), id === "damaged" ? "broken" : archive(id, 2));
        }
      } finally {
        state.close();
      }
    });
    generation.close();
    const dir = generation.directory;
    const dbPath = join(dir, "cli", "db", "db.sqlite");
    using db = openSessionDatabase(dbPath);
    SqliteTranscriptStore.create(
      db,
      SessionManager.inMemory(dir, { id: "native" }).getHeader(),
      dbPath,
      "damaged",
      "fork",
    );
    // Resume after parent content committed but before its catalog metadata was imported.
    using projection = new DatabaseSync(join(dir, "history.sqlite"));
    const parent = new HistoryIndex(join(dir, "parent.jsonl"), projection, undefined, false, db);
    await parent.load();
    const system = [{ role: "system" as const, content: "original instructions" }];
    parent.promptSnapshot("provider", "model", system);
    parent.close();
    if (entrypoint === "command") {
      const result = runMigration(home, dir, desktop, 1);
      expect(result.desktopVerified).toBe(4);
      expect(result.errors).toHaveLength(4);
    } else {
      const settings = new SettingsStore(dir, {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.alloc(0),
        decryptString: () => "",
      });
      const host = new SessionHost(dir, settings, home);
      try {
        await host.init();
        const diagnostics = host
          .listRecentSessions()
          .filter((task) => task.diagnostic)
          .map((task) => task.id);
        expect(diagnostics.sort()).toEqual(["cycle-a", "cycle-b", "damaged", "dependent"]);
      } finally {
        await host.close();
        settings.close();
      }
    }
    expect(db.prepare("select id,title from session order by id").all()).toEqual([
      { id: "fork", title: "Saved title(2)" },
      { id: "grandchild", title: "Saved title(3)" },
      { id: "native", title: "Untitled session" },
      { id: "parent", title: "Saved title" },
    ]);
    const snapshots = db.prepare("select data from session_entry where type='runtime/prompt_snapshot'").all();
    expect(snapshots).toHaveLength(3);
    for (const row of snapshots) expect(JSON.parse(String(row.data)).system).toEqual(system);
  },
);

it("migrates legacy CLI, SDK children and desktop via the command, and resumes after a corrupt source", () => {
  const home = mkdtempSync(join(tmpdir(), "zpi-cli-import-"));
  roots.push(home);
  const product = join(home, ".zpi");
  const desktop = join(home, "desktop-profile");
  const cli = join(product, "agent", "sessions");
  const sdk = join(product, "sdk", "sessions");
  const bad = join(cli, "00-damaged.jsonl");
  const originals = new Map<string, string>([
    [bad, `${archive("repaired")}{broken}\n`],
    [join(cli, "zz-healthy.jsonl"), archive("healthy")],
    [join(sdk, "parent.jsonl"), archive("parent")],
    [join(sdk, "parent", "subagents", "agent-worker.jsonl"), archive("original-child")],
  ]);
  const generation = openStorageGeneration(desktop, (directory) => {
    const state = new StateStore(join(directory, "state.sqlite"), ":memory:");
    try {
      state.upsertTask({
        id: "desktop",
        title: "Archived desktop task",
        titleState: "manual",
        status: "aborted",
        currentSelection: { provider: "composer-provider", modelId: "composer-model", reasoning: "high" },
        createdAt: 1,
        updatedAt: 2,
        projectId: null,
        cwd: "/fixture",
        sessionFile: "desktop.jsonl",
      });
      state.setQueue("desktop", {
        autoDrain: false,
        items: [
          {
            id: "legacy-queued",
            text: "follow up after restart",
            state: "queued",
            fileReferences: [],
            attachments: [],
            selection: { provider: "composer-provider", modelId: "composer-model", reasoning: "high" },
          },
        ],
      });
    } finally {
      state.close();
    }
  });
  generation.close();
  originals.set(join(generation.directory, "desktop.jsonl"), archive("desktop", 2));
  for (const [path, bytes] of originals) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  using projections = new DatabaseSync(join(generation.directory, "history.sqlite"));
  ensureTranscriptSchema(projections);
  const seedProjection = (key: string) =>
    projections.prepare("INSERT INTO transcript_search VALUES(?,1,'old','legacy')").run(key);
  const legacyProjectionKeys = () =>
    projections
      .prepare("SELECT path FROM transcript_search WHERE run_id='old' ORDER BY path")
      .all()
      .map((row) => row.path);
  seedProjection("desktop.jsonl");
  seedProjection("unimported.jsonl");
  const first = runMigration(home, product, desktop, 1);
  expect(legacyProjectionKeys()).toEqual(["unimported.jsonl"]);
  expect(first.errors).toHaveLength(1);
  expect(first.errors[0]).toContain(bad);
  expect(first.desktopVerified).toBe(1);
  expect(first.database).toBe(join(product, "cli", "db", "db.sqlite"));
  using db = new DatabaseSync(first.database, { readOnly: true });
  expect(
    db
      .prepare(
        "select session_id,delivery,status,json_extract(payload,'$.text') as text from session_input where id=?",
      )
      .get("legacy-queued"),
  ).toEqual({
    session_id: "desktop",
    delivery: "queue",
    status: "admitted",
    text: "follow up after restart",
  });
  const facts = () =>
    db.prepare("SELECT title,title_source,last_outcome FROM session WHERE id='desktop'").get();
  const model = () =>
    JSON.parse(
      String(
        db
          .prepare(
            "SELECT data FROM session_entry WHERE session_id='desktop' AND type='runtime/model_selection'",
          )
          .get()?.data,
      ),
    ).modelSelection;
  expect(facts()).toEqual({
    title: "Archived desktop task",
    title_source: "custom",
    last_outcome: "interrupted",
  });
  expect(SessionManager.openById(db.location() ?? "", "desktop", false).getStateAt()).toMatchObject({
    model: { provider: "composer-provider", modelId: "composer-model" },
    thinkingLevel: "high",
  });
  expect(model()).toEqual({
    providerId: "composer-provider",
    modelId: "composer-model",
    options: { reasoningLevel: "high" },
  });
  using taskIndex = new DatabaseSync(join(product, "v2", "tasks-index.sqlite"));
  const search = () =>
    taskIndex.prepare("SELECT searchable_text FROM tasks WHERE task_id='desktop'").get()?.searchable_text;
  expect(search()).toBe("visible archived turn");
  const sessions = () =>
    db
      .prepare("SELECT id FROM session ORDER BY id")
      .all()
      .map((row) => row.id);
  const child = db
    .prepare("SELECT id FROM session WHERE parent_id='parent' AND task_type='subagent_child'")
    .get();
  expect(child?.id).toBe(sdkChildSessionId("parent", "worker"));
  expect(
    JSON.parse(
      String(
        db
          .prepare("SELECT data FROM session_entry WHERE session_id=? AND type='zpi/header'")
          .get(String(child?.id))?.data,
      ),
    ),
  ).toMatchObject({ id: "original-child", sdkAgentId: "worker" });
  expect(sessions()).toEqual([child?.id, "desktop", "healthy", "parent"]);
  const texts = () =>
    db
      .prepare(
        "SELECT json_extract(data,'$.text') AS text FROM part WHERE json_extract(data,'$.type')='text' ORDER BY text",
      )
      .all()
      .map((row) => row.text);
  expect(texts()).toEqual(
    ["desktop", "healthy", "original-child", "parent"].map((id) => `original text of ${id}`),
  );
  const receipts = () =>
    db
      .prepare("SELECT key FROM local_setting WHERE namespace='zpi.jsonl_import' ORDER BY key")
      .all()
      .map((row) => row.key);
  expect(receipts()).toEqual([...originals.keys()].filter((p) => p !== bad).sort());
  expect(first.catalogBackups).toHaveLength(1);
  const [catalogPath] = first.catalogBackups;
  const catalogs = () =>
    readdirSync(join(product, "backup")).filter((name) => name.startsWith("session-jsonl-"));
  expect(catalogs()).toHaveLength(1);
  expect(catalogPath).toBe(join(product, "backup", catalogs()[0], "state.sqlite"));
  {
    using backup = new DatabaseSync(catalogPath, { readOnly: true });
    expect(backup.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(
      backup.prepare("SELECT json_extract(data,'$.sessionFile') AS file FROM tasks WHERE id='desktop'").get()
        ?.file,
    ).toBe("desktop.jsonl");
  }
  const catalogBytes = readFileSync(catalogPath);
  using state = new DatabaseSync(join(generation.directory, "state.sqlite"), { readOnly: true });
  const task = state
    .prepare("SELECT json_extract(data,'$.sessionFile') AS file FROM tasks WHERE id='desktop'")
    .get();
  expect(parseSessionLocator(String(task?.file))).toEqual({ dbPath: first.database, sessionId: "desktop" });
  for (const [path, bytes] of originals) expect(readFileSync(path, "utf8")).toBe(bytes);
  expect(first.archivesVerified).toBe(3);

  originals.set(bad, archive("repaired"));
  writeFileSync(bad, archive("repaired"));
  // Reproduce an earlier, already-switched import lacking desktop metadata and a populated search index.
  {
    using missing = new DatabaseSync(first.database);
    missing.exec(`UPDATE local_setting SET value=json_remove(value,'$.desktopFacts') WHERE namespace='zpi.jsonl_import';
      UPDATE session SET title='first input',title_source='first_input',last_outcome=NULL WHERE id='desktop';
      DELETE FROM session_entry WHERE session_id='desktop' AND type='runtime/model_selection'`);
    using shell = new DatabaseSync(join(generation.directory, "state.sqlite"));
    shell.exec(
      `UPDATE tasks SET title='Generated desktop title',data=json_set(json_remove(data,'$.currentSelection'),'$.titleState','generated','$.title','Generated desktop title') WHERE id='desktop'`,
    );
    taskIndex.exec("UPDATE tasks SET searchable_text='' WHERE task_id='desktop'");
  }
  // Simulate an older importer that switched the catalog but left an orphaned search projection.
  seedProjection("desktop.jsonl");
  const repaired = runMigration(home, product, desktop, 0);
  expect(legacyProjectionKeys()).toEqual(["unimported.jsonl"]);
  expect(facts()).toEqual({
    title: "Generated desktop title",
    title_source: "generated",
    last_outcome: "interrupted",
  });
  expect(model()).toEqual({
    providerId: "run-provider",
    modelId: "run-model",
    options: { reasoningLevel: "medium" },
  });
  expect(search()).toBe("visible archived turn");
  {
    using newer = new DatabaseSync(first.database);
    newer.exec(`UPDATE session SET title='New SQLite title',title_source='custom',last_outcome='completed' WHERE id='desktop';
      UPDATE session_entry SET data=json_set(data,'$.modelSelection.modelId','new-sqlite-model') WHERE session_id='desktop' AND type='runtime/model_selection'`);
  }
  expect(repaired).toEqual({
    database: first.database,
    archivesVerified: 4,
    desktopVerified: 1,
    catalogBackups: [],
    errors: [],
  });
  expect(sessions()).toEqual([child?.id, "desktop", "healthy", "parent", "repaired"]);
  expect(texts().at(-1)).toBe("original text of repaired");
  expect(receipts()).toEqual([...originals.keys()].sort());
  const rows = () =>
    ["session", "message", "part", "session_entry", "session_input", "local_setting", "schema_migration"].map(
      (table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const before = rows();
  expect(runMigration(home, product, desktop, 0)).toEqual(repaired);
  expect(rows()).toEqual(before);
  expect(catalogs()).toHaveLength(1);
  expect(readFileSync(catalogPath)).toEqual(catalogBytes);
  for (const [path, bytes] of originals) expect(readFileSync(path, "utf8")).toBe(bytes);
}, 90_000);
