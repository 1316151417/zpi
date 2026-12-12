import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { emptyAssistant } from "@zpi-dev/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chunk, done, fakeModel, send } from "../../../tests/fake-server.ts";
import { HistoryIndex } from "../src/main/history-index.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { distinctTaskSnippets } from "../src/renderer/task-search-model.ts";
import { buildTaskSearchSnippets, unassignedTaskWorkspace } from "../src/shared/task-search.ts";
import { seedHistory } from "./helpers/history-fixture.ts";
import { readHistory, sessionStoreAt } from "./helpers/history-reader.ts";
import { fixture as hostFixture } from "./helpers/host-fixture.ts";
import { cleanup, setup } from "./helpers/session-fixture.ts";

afterEach(() => vi.restoreAllMocks());

it("finds non-ASCII body text with the same case conversion as titles and snippets", async () => {
  const f = await hostFixture((_, response) => {
    send(response, chunk({ content: "Äpfel ÉCOLE ΟΣ İx" }));
    done(response);
  });
  const session = await f.host.createSession(f.a.id);
  const run = await f.host.startRun({ sessionId: session.id, text: "Fruit glossary" });
  await f.host.activeRuns.get(session.id)?.done;
  f.host.renameSession(session.id, "Fruit glossary");
  for (const query of ["pfel", "Äpfel", "äpfel", "école", "ΟΣ", "ος", "x"]) {
    expect(await f.host.searchTasks(query)).toMatchObject([
      { id: session.id, snippets: [{ runId: run.runId }] },
    ]);
  }
});

it("maps expanded lowercase matches and context back to the original run offsets", () => {
  expect(
    buildTaskSearchSnippets(
      [
        { runId: "first", text: "İ" },
        { runId: "second", text: "x" },
      ],
      "x",
    ),
  ).toMatchObject([{ runId: "second", matchBefore: "", matchAfter: "" }]);
  expect(buildTaskSearchSnippets([{ runId: "r", text: "İx" }], "x")).toMatchObject([
    { runId: "r", matchBefore: "İ", matchAfter: "" },
  ]);
  expect(buildTaskSearchSnippets([{ runId: "r", text: "aİz" }], "i")).toMatchObject([
    { runId: "r", matchBefore: "a", matchAfter: "z" },
  ]);
});

it("reads matching history segments lazily and stops after four snippets", () => {
  let visited = 0;
  function* segments() {
    for (let i = 0; i < 80; i++) {
      visited++;
      yield { runId: `run-${i}`, text: `${"x".repeat(210_000)} Needle ${i}` };
    }
  }
  const snippets = buildTaskSearchSnippets(segments(), "needle");
  expect(visited).toBe(4);
  expect(snippets.map((snippet) => snippet.runId)).toEqual(["run-0", "run-1", "run-2", "run-3"]);
  expect(snippets.every((snippet) => snippet.text.length <= 140)).toBe(true);
});

it("keeps original Unicode match context beyond the old index limit without crossing entries", () => {
  const prefix = `İ${"x".repeat(210_000)} `;
  expect(buildTaskSearchSnippets([{ runId: "long", text: `${prefix}ÄPFEL İx suffix` }], "i")).toMatchObject([
    { runId: "long", matchBefore: "", matchAfter: "x".repeat(72) },
    { runId: "long", matchBefore: `${"x".repeat(13)} ÄPFEL `, matchAfter: "x suffix" },
  ]);
  expect(
    buildTaskSearchSnippets(
      [
        { runId: "first", text: "before needle" },
        { runId: "second", text: "after needle" },
      ],
      "needle",
    ),
  ).toMatchObject([
    { runId: "first", matchBefore: "before ", matchAfter: "" },
    { runId: "second", matchBefore: "after ", matchAfter: "" },
  ]);
});

it("finds late matches across long unopened tasks without widening the task index or scanning on main", async () => {
  const f = await setup();
  const first = seedHistory(f.settings.state, f.dir, f.cwd, 1, { updatedAt: 1 });
  const second = seedHistory(f.settings.state, f.dir, f.cwd, 1, { updatedAt: 2 });
  await f.host.close();
  for (const [task, text] of [
    [first, "第一个任务的 ÄPFEL"],
    [second, "第二个任务的 ÄPFEL"],
  ] as const) {
    const store = sessionStoreAt(task.file);
    for (const [n, body] of ["🙂".repeat(110_000), "A".repeat(1_100_000), text].entries()) {
      store.append({
        type: "message",
        id: `long-${n}`,
        parentId: store.getTail(store.snapshot())?.entry.id ?? null,
        timestamp: new Date().toISOString(),
        message: { ...emptyAssistant(fakeModel("")), content: [{ type: "text", text: body }] },
      });
    }
  }
  const host = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
  cleanup.push(() => host.close());
  await host.init();
  const scan = vi.spyOn(HistoryIndex.prototype, "searchTextFor");
  const found = await host.searchTasks("äpfel");
  expect(found.map((task) => task.id)).toEqual([second.id, first.id]);
  expect(found.map((task) => task.snippets[0]?.text)).toEqual(["第二个任务的 ÄPFEL", "第一个任务的 ÄPFEL"]);
  expect(await host.searchTasks("第一个任务的")).toMatchObject([{ id: first.id }]);
  expect(await host.searchTasks("not-in-either-history")).toEqual([]);
  expect(await host.searchTasks("äpfel", join(f.cwd, "elsewhere"))).toEqual([]);
  expect(await host.searchTasks("历史标题")).toMatchObject([{ id: second.id }, { id: first.id }]);
  expect(scan).not.toHaveBeenCalled();
  const storage = host["historyStorage"];
  const batches = vi.spyOn(storage, "request");
  let cancelled = false;
  const stale = host.searchTasks("äpfel", null, () => cancelled);
  cancelled = true;
  expect(await stale).toEqual([]);
  expect(batches.mock.calls.filter(([command]) => command.type === "search")).toHaveLength(1);
  const read = storage.searchLongHistory.bind(storage);
  const page = vi.spyOn(storage, "searchLongHistory");
  page.mockImplementationOnce(read).mockImplementationOnce(async (...args) => {
    await host.archiveSession(second.id);
    return read(...args);
  });
  expect((await host.searchTasks("äpfel")).map((task) => task.id)).toEqual([first.id]);
  const rows = f.settings.state.db.prepare("select searchable_text from task_index.tasks").all();
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(String(row.searchable_text).length).toBeLessThanOrEqual(200_000);
    expect(String(row.searchable_text)).not.toContain("ÄPFEL");
  }
});

it.each(["short", "long"])(
  "finds text across an embedded NUL in a %s history without changing the original",
  async (size) => {
    const f = await setup();
    const body = `${size === "long" ? "x".repeat(200_010) : ""}猫\0ÄPFEL 后缀 \\u0000`;
    const task = seedHistory(f.settings.state, f.dir, f.cwd, 2, {
      answer: (n) => (n === 0 ? "unrelated\0row" : body),
    });
    await f.host.close();
    const original = readHistory(task.file);
    expect(original).toContain(JSON.stringify(body));
    const host = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
    cleanup.push(() => host.close());
    await host.init();
    const worker = vi.spyOn(host["historyStorage"], "searchLongHistory");
    for (const query of ["äpfel", "猫 äpfel"]) {
      expect(await host.searchTasks(query)).toMatchObject([
        {
          id: task.id,
          snippets: [
            { runId: "run-1", matchAfter: " 后缀 \\u0000", text: expect.stringContaining("猫 ÄPFEL") },
          ],
        },
      ]);
    }
    expect(worker).toHaveBeenCalledTimes(size === "long" ? 2 : 0);
    if (size === "short") {
      const index = host["historyStorage"].searchProjection(task.file);
      expect([...index.searchTextFor("ÄPFEL", 1)]).toEqual([
        { runId: "run-1", text: "猫 ÄPFEL 后缀 \\u0000" },
      ]);
    }
    expect(readHistory(task.file)).toBe(original);
  },
);

it("drops replaced earlier matches during a later worker search but retains titles and appended prefixes", async () => {
  const f = await setup();
  const seed = (updatedAt: number, long = false) =>
    seedHistory(f.settings.state, f.dir, f.cwd, 1, {
      updatedAt,
      answer: () => `${long ? "x".repeat(200_010) : ""}search marker ${updatedAt}`,
    });
  const renamed = seedHistory(f.settings.state, f.dir, f.cwd, 1, { updatedAt: 6, answer: () => "plain" });
  const title = seed(5);
  const short = seed(4);
  const long = seed(3, true);
  const appended = seed(2);
  const last = seed(1, true);
  const later = seed(0);
  await f.host.close();
  const host = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
  cleanup.push(() => host.close());
  await host.init();
  host.renameSession(renamed.id, "Search marker before renaming");
  host.renameSession(title.id, "Search marker in title");
  const query = () => host.searchTasks("search marker");
  expect((await query()).map((item) => item.id)).toEqual([
    renamed.id,
    title.id,
    short.id,
    long.id,
    appended.id,
    last.id,
    later.id,
  ]);
  const storage = host["historyStorage"];
  const read = storage.searchLongHistory.bind(storage);
  vi.spyOn(storage, "searchLongHistory").mockImplementation(async (...args) => {
    if (args[0] === last.file) {
      host.renameSession(renamed.id, "No longer relevant");
      for (const item of [short, long, title, later]) {
        const index = host["requiredIndex"](item.id);
        await index.replaceAsync(index.getHeader(), []);
      }
      const index = host["requiredIndex"](appended.id);
      await index.appendAsync({
        type: "message",
        id: "appended",
        parentId: index.data.parentId,
        timestamp: new Date().toISOString(),
        message: { ...emptyAssistant(fakeModel("")), content: [{ type: "text", text: "another turn" }] },
      });
    }
    return read(...args);
  });
  expect(await query()).toMatchObject([
    { id: title.id, snippets: [] },
    { id: appended.id, snippets: [{ text: "search marker 2", runId: "run-0" }] },
    { id: last.id, snippets: [{ runId: "run-0" }] },
  ]);
});

describe("task list search", () => {
  it("finds unopened history, rebuilds old indexes, excludes drafts/children/archives and ignores tools/thinking", async () => {
    const f = await setup();
    const seed = seedHistory(f.settings.state, f.dir, f.cwd, 30);
    await f.host.close();
    const host = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
    await host.init();
    cleanup.push(() => host.close());
    const cache = new DatabaseSync(join(f.dir, "history.sqlite"));
    cleanup.push(async () => cache.close());
    expect(cache.prepare("SELECT count(*) AS n FROM transcript_search").get()?.n).toBeGreaterThan(0);
    expect(await host.searchTasks("完整第一条用户上下文")).toEqual([]); // The visible run input owns user text.
    expect((await host.searchTasks("用户上下文 0"))[0]).toMatchObject({
      id: seed.id,
      snippets: [{ runId: "run-0" }],
    });
    expect((await host.searchTasks("最终回复 0"))[0].snippets[0].runId).toBe("run-0");
    expect(await host.searchTasks("工具结果")).toEqual([]);
    expect(await host.searchTasks("思考")).toEqual([]);
    await host.createSession(null);
    const searchText = vi.spyOn(HistoryIndex.prototype, "searchTextFor");
    expect(await host.searchTasks("  ")).toMatchObject([{ id: seed.id, snippets: [] }]);
    expect(searchText).not.toHaveBeenCalled();
    host.renameSession(seed.id, "Needle task");
    expect((await host.searchTasks("  NEEDLE  "))[0]).toMatchObject({ id: seed.id, title: "Needle task" });
    await host.archiveSession(seed.id);
    expect(await host.searchTasks("needle")).toEqual([]);
    await host.restoreSession(seed.id);
    expect((await host.searchTasks("needle"))[0].id).toBe(seed.id);
    await host.close();
    cache.exec("DELETE FROM transcript_state");
    const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
    await reopened.init();
    cleanup.push(() => reopened.close());
    expect((await reopened.searchTasks("最终回复 0"))[0].id).toBe(seed.id);
    await expect(reopened.searchTasks("x".repeat(501))).rejects.toThrow("任务查询无效");
  });

  it("stops searching history after the 80 most recent matches", async () => {
    const f = await setup();
    const project = await f.host.addProject(f.cwd);
    const ids = Array.from(
      { length: 82 },
      (_, i) =>
        seedHistory(f.settings.state, f.dir, f.cwd, 1, { projectId: project.id, createdAt: i, updatedAt: i })
          .id,
    );
    // This older unassigned task is outside the global 80 most recent.
    const unassigned = seedHistory(f.settings.state, f.dir, join(f.cwd, "draft"), 0, {
      createdAt: 0,
      updatedAt: 0,
    });
    // A newer nonmatch must not consume a result slot.
    const newer = seedHistory(f.settings.state, f.dir, f.cwd, 0, { projectId: project.id, updatedAt: 100 });
    sessionStoreAt(newer.file).append({
      type: "message",
      id: "long-nonmatch",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { ...emptyAssistant(fakeModel("")), content: [{ type: "text", text: "x".repeat(199_999) }] },
    });
    await f.host.close();
    const host = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
    await host.init();
    cleanup.push(() => host.close());
    const searchIndex = vi.spyOn(f.settings.state.taskIndex, "search");
    const searchText = vi.spyOn(HistoryIndex.prototype, "searchTextFor");
    const results = await host.searchTasks("最终回复");
    expect(results.map((task) => task.id)).toEqual(ids.reverse().slice(0, 80));
    expect(results.every((task) => task.snippets[0]?.runId === "run-0")).toBe(true);
    expect(searchIndex).toHaveBeenCalledTimes(1);
    expect(searchText).toHaveBeenCalledTimes(80);
    expect((await host.searchTasks("", unassignedTaskWorkspace)).map((task) => task.id)).toEqual([
      unassigned.id,
    ]);
  });

  it("searches tasks across projects and sorts by activity", async () => {
    const f = await setup();
    const other = join(f.dir, "other");
    await mkdir(other);
    const project = await f.host.addProject(other);
    const first = seedHistory(f.settings.state, f.dir, f.cwd, 2);
    const second = seedHistory(f.settings.state, f.dir, other, 1, { projectId: project.id });
    await f.host.close();
    const host = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
    await host.init();
    cleanup.push(() => host.close());
    expect((await host.searchTasks("最终回复")).map((task) => task.id)).toEqual([second.id, first.id]);
    expect((await host.searchTasks("", f.cwd)).map((task) => task.id)).toEqual([first.id]);
  });

  it("keeps four distinct context windows, deduplicates rows", () => {
    const segments = [
      { runId: "r", text: Array.from({ length: 8 }, (_, i) => `needle ${i}${"-".repeat(200)}`).join(" ") },
    ];
    const snippets = buildTaskSearchSnippets(segments, "needle");
    expect(snippets).toHaveLength(4);
    expect(snippets.every((snippet) => snippet.text.length <= 140 && snippet.text.includes("needle"))).toBe(
      true,
    );
    expect(buildTaskSearchSnippets(segments, "title")).toEqual([{ text: segments[0].text.slice(0, 140) }]);
    expect(buildTaskSearchSnippets(segments, "")).toEqual([]);
    expect(distinctTaskSnippets([...snippets, ...snippets])).toEqual(snippets);
  });
});

it("finds a native write committed while the desktop was closed", async () => {
  const f = await setup();
  const task = await f.host.createSession(null);
  await f.host.startRun({ sessionId: task.id, text: "original turn" });
  await f.host.activeRuns.get(task.id)?.done;
  const locator = f.host.sessionPath(task.id);
  await f.host.close();
  const store = sessionStoreAt(locator);
  store.append({
    type: "message",
    id: "offline-reply",
    parentId: store.getTail(store.snapshot())?.entry.id ?? null,
    timestamp: new Date().toISOString(),
    message: { ...emptyAssistant(fakeModel("")), content: [{ type: "text", text: "offline unique answer" }] },
  });
  const restored = new SessionHost(f.dir, f.settings, join(f.dir, "resources"), f.cwd);
  cleanup.push(() => restored.close());
  await restored.init();
  expect(restored["indexes"].size).toBe(0);
  expect(await restored.searchTasks("offline unique answer")).toMatchObject([{ id: task.id }]);
});
