import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { RunView, ViewBlock } from "@zpi-dev/ui";
import { expect, it, vi } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { publishedVisualization, VisualizationStore } from "../src/main/visualization-store.ts";
import { cleanup, fixture, run } from "./helpers/context-fixture.ts";
import { isolatedHistory, sessionStoreAt } from "./helpers/history-reader.ts";

type Tool = Extract<ViewBlock, { type: "tool" }>;
function widget(id: string, toolCallId: string, html: string): Tool {
  return {
    id,
    messageId: "assistant",
    type: "tool",
    toolCallId,
    name: "show_widget",
    argsText: JSON.stringify({ title: "图表", widget_code: html }),
    status: "preparing",
    output: "",
  };
}
function turn(orderedBlocks: ViewBlock[], status: RunView["status"] = "running"): RunView {
  return { runId: "run", status, userMessage: "", orderedBlocks, finalAnswerBlockIds: [], startedAt: 1 };
}

async function checkpointStore() {
  const root = await mkdtemp(join(tmpdir(), "zpi-checkpoint-failure-"));
  const report = vi.fn();
  const store = new VisualizationStore(root, report);
  const dir = store.directory("workspace", "session");
  cleanup.push(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, report, store, dir };
}

it.skipIf(process.platform === "win32").each(["published", "draft"])(
  "rejects a %s widget FIFO without waiting for a writer",
  async (action) => {
    const { report, store, dir } = await checkpointStore();
    let name: string;
    let read: () => Promise<unknown>;
    if (action === "published") {
      const id = randomUUID();
      name = `${id}.html`;
      await mkdir(dir);
      await writeFile(join(dir, name), "<p>draft</p>");
      read = () => store.readLegacy(dir, id);
    } else {
      store.observe(dir, turn([widget("card", "call", "<p>draft</p>")], "interrupted"));
      await store.close();
      [name] = await readdir(dir);
      read = () => store.readDrafts(dir, "run");
    }
    const path = join(dir, name);
    await rm(path);
    await promisify(execFile)("mkfifo", [path]);
    const reading = read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = Promise.race([
        reading,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Widget read blocked")), 1000);
        }),
      ]);
      if (action === "published") await expect(result).rejects.toThrow("无效的可视化文件");
      else {
        await expect(result).resolves.toEqual([]);
        expect(report).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining("无效的可视化文件") }),
        );
      }
    } finally {
      clearTimeout(timer);
      // Release the reader even if a regression blocks a libuv worker.
      const release = await open(path, constants.O_RDWR | constants.O_NONBLOCK);
      await reading.catch(() => {});
      await release.close();
    }
  },
);

it.each(["root", "session"])(
  "does not withdraw a widget from another directory through a replaced %s symlink",
  async (target) => {
    const { root, report } = await checkpointStore();
    const storage = join(root, "widgets");
    const store = new VisualizationStore(storage, report);
    const dir = store.directory("workspace", "session");
    store.observe(dir, turn([widget("card", "call", "<p>draft</p>")]));
    await store.close();
    const [name] = await readdir(dir);
    const backup = join(root, "original");
    const other = join(root, "unrelated");
    const replaced = target === "session" ? dir : storage;
    const unrelated = target === "session" ? other : join(other, basename(dir));
    await rename(replaced, backup);
    await mkdir(unrelated, { recursive: true });
    await writeFile(join(unrelated, name), "unrelated data");
    await symlink(other, replaced, "junction");
    store.observe(dir, turn([], "interrupted"));
    await store.close();
    expect(await readFile(join(unrelated, name), "utf8")).toBe("unrelated data");
    expect(report).toHaveBeenCalled();
    await rm(replaced);
    await rename(backup, replaced);
    await store.close();
    expect(await readdir(dir)).toEqual([]);
  },
);

it.each(["running", "interrupted"] as const)(
  "retries a failed %s widget checkpoint at close without requiring another event",
  async (status) => {
    const { root, report, store, dir } = await checkpointStore();
    await writeFile(dir, "not a directory");
    store.observe(dir, turn([widget("card", "call", "<p>draft</p>")], status));
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await rm(dir);
    await store.close();
    const reopened = new VisualizationStore(root, report);
    expect(await reopened.readDrafts(dir, "run")).toMatchObject([{ id: "card", html: "<p>draft</p>" }]);
    expect(report).toHaveBeenCalledOnce();
  },
);

it.each(["replace", "withdraw"] as const)(
  "retries a failed final widget %s on read instead of returning an older frame",
  async (action) => {
    const { root, report, store, dir } = await checkpointStore();
    store.observe(dir, turn([widget("card", "call", "<p>old</p>")]));
    await store.close();
    const [name] = await readdir(dir);
    const path = join(dir, name);
    const backup = join(root, "saved");
    await rename(path, backup);
    await mkdir(path);
    const final = action === "withdraw" ? [] : [widget("card", "call", "<p>latest</p>")];
    store.observe(dir, turn(final, "interrupted"));
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    await rm(path, { recursive: true });
    await rename(backup, path);
    const expected = action === "withdraw" ? [] : [{ id: "card", html: "<p>latest</p>" }];
    expect(await store.readDrafts(dir, "run")).toMatchObject(expected);
    const reopened = new VisualizationStore(root, report);
    expect(await reopened.readDrafts(dir, "run")).toMatchObject(expected);
    expect(await readdir(dir)).toEqual(action === "withdraw" ? [] : [name]);
    expect(report).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["replace", "withdraw"] as const)(
  "keeps a final widget %s visible while its directory remains read-only",
  async (action) => {
    const { root, report, store, dir } = await checkpointStore();
    store.observe(dir, turn([widget("card", "call", "<p>old</p>")]));
    await store.close();
    await chmod(dir, 0o500);
    const expected = action === "withdraw" ? [] : [{ id: "card", html: "<p>latest</p>" }];
    const reopened = new VisualizationStore(root, report);
    try {
      const final = action === "withdraw" ? [] : [widget("card", "call", "<p>latest</p>")];
      store.observe(dir, turn(final, "interrupted"));
      const drafts = await store.readDrafts(dir, "run");
      expect(report).toHaveBeenCalledTimes(2);
      expect(await reopened.readDrafts(dir, "run")).toMatchObject([{ html: "<p>old</p>" }]);
      expect(drafts).toMatchObject(expected);
      if (drafts[0]) drafts[0].html = "modified by caller";
      expect(await store.readDrafts(dir, "run")).toMatchObject(expected);
    } finally {
      await chmod(dir, 0o700);
    }
    await store.close();
    expect(await reopened.readDrafts(dir, "run")).toMatchObject(expected);
  },
);

it("limits pending final drafts to the same UTF-8 budget used on disk", async () => {
  const { root, store, dir } = await checkpointStore();
  await writeFile(dir, "not a directory");
  const html = `<p>${"测".repeat(84_000)}</p>`;
  const large = Array.from({ length: 35 }, (_, i) => widget(`block-${i}`, `call-${i}`, html));
  store.observe(dir, turn([...large, widget("last", "last", "<p>small</p>")], "interrupted"));
  const pending = await store.readDrafts(dir, "run");
  expect(pending.map(({ id }) => id)).toEqual([...large.slice(0, 33).map(({ id }) => id), "last"]);
  expect(Buffer.byteLength(JSON.stringify(pending))).toBeLessThanOrEqual(8 * 1024 * 1024);
  await rm(dir);
  await store.close();
  expect(await new VisualizationStore(root, vi.fn()).readDrafts(dir, "run")).toEqual(pending);
});

it("a retry queued just before session removal cannot recreate its widget directory", async () => {
  const { root, report, store, dir } = await checkpointStore();
  await writeFile(dir, "not a directory");
  store.observe(dir, turn([widget("card", "call", "<p>draft</p>")], "interrupted"));
  await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
  await rm(dir);
  const read = store.readDrafts(dir, "run");
  await store.remove(dir);
  expect(await read).toEqual([]);
  await store.close();
  expect(await readdir(root)).toEqual([]);
  expect(report).toHaveBeenCalledOnce();
});

it("keeps the last checkpoint of each failed widget across an oversized update and removes reset or published calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-checkpoint-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const report = vi.fn();
  const store = new VisualizationStore(root, report);
  cleanup.push(() => store.close());
  const dir = store.directory("workspace", "session");
  const first = widget("one", "", "<p>开始</p>");
  const second = widget("two", "published", "<p>第二张</p>");
  const third = widget("three", "reset", "<p>撤回的调用</p>");
  store.observe(dir, turn([first, second, third]));
  await expect.poll(async () => (await store.readDrafts(dir, "run")).length).toBe(3);

  const checkpoint = "<p>最后一帧已落盘🥭</p>";
  const ready = widget("one", "oversized", checkpoint);
  store.observe(dir, turn([ready, second, third]));
  await expect
    .poll(async () => (await store.readDrafts(dir, "run"))[0]?.html, { timeout: 5000 })
    .toBe(checkpoint);

  const fourth = widget("four", "failed", "<output>已保存</output>");
  store.observe(dir, turn([ready, second, fourth]));
  const rejected = {
    ...widget("one-replayed", "oversized", "测".repeat(90_000)),
    status: "error" as const,
    isError: true,
  };
  store.observe(
    dir,
    turn(
      [
        rejected,
        { ...second, status: "completed", visualization: { id: randomUUID(), title: "第二张" } },
        { ...fourth, argsText: "", status: "error", isError: true },
      ],
      "completed",
    ),
  );
  await store.close();

  const reopened = new VisualizationStore(root, report);
  expect(await reopened.readDrafts(dir, "run")).toEqual([
    { id: "one-replayed", toolCallId: "oversized", title: "图表", html: checkpoint },
    { id: "four", toolCallId: "failed", title: "图表", html: "<output>已保存</output>" },
  ]);
  expect(report).not.toHaveBeenCalled();
});

it("leaves a failed widget checkpoint untouched while unrelated text changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-checkpoint-unchanged-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const store = new VisualizationStore(root, vi.fn());
  cleanup.push(() => store.close());
  const dir = store.directory("workspace", "session");
  const failed: Tool = {
    ...widget("card", "failed", "<output>草稿</output>"),
    status: "error",
    isError: true,
  };
  store.observe(dir, turn([failed]));
  await store.close();
  const [file] = await readdir(dir);
  const path = join(dir, file);
  await utimes(path, 10, 10);
  store.observe(dir, turn([failed, { type: "text", id: "answer", messageId: "assistant", text: "继续" }]));
  await store.close();
  expect((await stat(path)).mtimeMs).toBe(10000);
  expect((await store.readDrafts(dir, "run")).map(({ id }) => id)).toEqual(["card"]);
});

it("replaces an old checkpoint with current drafts that fit its UTF-8 budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "zpi-checkpoint-budget-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const report = vi.fn();
  const store = new VisualizationStore(root, report);
  cleanup.push(() => store.close());
  const dir = store.directory("workspace", "session");
  const published = widget("published", "published", "<p>已发布</p>");
  const withdrawn = widget("withdrawn", "withdrawn", "<p>已撤回</p>");
  store.observe(dir, turn([published, withdrawn]));
  await expect.poll(async () => (await store.readDrafts(dir, "run")).length).toBe(2);

  // Each draft fits the tool's 256 KiB limit. The serialized collection exceeds 8 MiB.
  const html = `<p>${"测".repeat(84_000)}</p>`;
  const large = Array.from({ length: 35 }, (_, index) => widget(`block-${index}`, `call-${index}`, html));
  const small = widget("last", "last", "<p>仍可容纳</p>");
  store.observe(
    dir,
    turn(
      [
        { ...published, status: "completed", visualization: { id: randomUUID(), title: "已发布" } },
        ...large,
        small,
      ],
      "interrupted",
    ),
  );
  await store.close();

  const restored = await new VisualizationStore(root, report).readDrafts(dir, "run");
  expect(restored.map((draft) => draft.id)).toEqual([
    ...large.slice(0, 33).map((block) => block.id),
    small.id,
  ]);
  expect(Buffer.byteLength(JSON.stringify(restored))).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(report).not.toHaveBeenCalled();
});

it("only activates a completed widget with matching, validated arguments", () => {
  const id = randomUUID();
  const content = "<b>complete</b>";
  const block: Tool = {
    ...widget("card", "call", content),
    status: "completed",
    visualization: { id, title: "图表" },
  };
  const read = (patch: Partial<Tool>) => publishedVisualization(turn([{ ...block, ...patch }]), id);
  expect(read({})).toBe(content);
  expect(read({ status: "running" })).toBeUndefined();
  expect(read({ isError: true })).toBeUndefined();
  expect(read({ visualization: undefined })).toBeUndefined();
  expect(read({ visualization: { id, title: "另一张图" } })).toBeUndefined();
  expect(read({ argsText: block.argsText.slice(0, -1) })).toBeUndefined();
  expect(() => read({ argsText: widget("card", "call", "<html/>").argsText })).toThrow("document wrappers");
});

it("reads widgets byte-for-byte from their owning run without separate HTML files, including in a fork", async () => {
  const html = '  <p title="摄氏度">🌡️ 15 °C</p>\n<script>const s = "a\\nb";</script>\n';
  const observe = vi.spyOn(VisualizationStore.prototype, "observe");
  cleanup.push(async () => observe.mockRestore());
  const f = await fixture((body, reply, index) => {
    if (index === 0) {
      send(
        reply,
        chunk({
          tool_calls: [
            {
              index: 0,
              id: "temperature-card",
              type: "function",
              function: {
                name: "show_widget",
                arguments: JSON.stringify({
                  text_before: "现在来试试转换器",
                  title: "转换",
                  widget_code: html,
                }),
              },
            },
          ],
        }),
      );
      done(reply, "tool_calls");
    } else if (index === 1) {
      const result = (body.messages as { role: string; content: string }[]).find(
        (row) => row.role === "tool",
      );
      const marker = result?.content.match(/::visualize\{id="[a-f0-9-]+"\}/u)?.[0];
      send(reply, chunk({ content: `温度演示\n\n${marker}\n\n演示结束` }));
      done(reply);
    } else {
      send(reply, chunk({ content: "完成" }));
      done(reply);
    }
  });
  await run(f, "展示面板");
  await run(f, "仅用文字回答");
  expect(
    observe.mock.calls.some(([, run]) =>
      run.orderedBlocks.some((block) => block.type === "text" && block.streaming && block.text),
    ),
  ).toBe(false);
  const [original, other] = f.host.getSessionSnapshot(f.session.id).view.runs;
  const artifact = original.orderedBlocks.find((block) => block.type === "tool")?.visualization;
  if (!artifact) throw new Error("Missing published fixture artifact");
  const reply = `温度演示\n\n::visualize{id="${artifact.id}"}\n\n演示结束`;
  expect(original.orderedBlocks.at(-1)).toMatchObject({ type: "text", text: reply });
  const index = isolatedHistory(f.host.sessionPath(f.session.id));
  await index.load();
  const search = index.searchIndexText();
  expect(search).toContain("现在来试试转换器");
  expect(search).not.toContain("摄氏度");
  expect(search).toContain("温度演示\n\n演示结束");
  expect(search).not.toContain(artifact.id);
  const store = new VisualizationStore(join(f.dir, "visualizations"), vi.fn());
  const directory = store.directory(f.workspace, f.session.id);
  const file = join(directory, `${artifact.id}.html`);
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  const transcript = sessionStoreAt(f.host.sessionPath(f.session.id));
  const snapshot = transcript.snapshot();
  const entries = Array.from(transcript.readRange(1, snapshot.endSeq, snapshot, ["message"]));
  const withoutSuccessfulResult = entries.filter(
    ({ entry }) => entry.type === "message" && entry.message.role !== "toolResult",
  );
  const withoutCall = entries.filter(
    ({ entry }) => entry.type === "message" && entry.message.role !== "assistant",
  );
  await expect(store.restore(directory, artifact.id, withoutSuccessfulResult)).rejects.toThrow("not_found");
  await expect(store.restore(directory, artifact.id, withoutCall)).rejects.toThrow("not_found");
  await expect(f.host.readVisualization(f.session.id, other.runId, artifact.id)).rejects.toThrow("not_found");
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  const fork = await f.host.forkSession(f.session.id, original.runId);
  expect(f.host.getSessionSnapshot(fork.id).view.runs[0].orderedBlocks.at(-1)).toMatchObject({ text: reply });
  expect(
    f.host.getSessionSnapshot(fork.id).view.runs[0].orderedBlocks.find((block) => block.type === "tool")
      ?.argsText,
  ).toContain("现在来试试转换器");
  expect(await f.host.readVisualization(fork.id, original.runId, artifact.id)).toBe(html);
  await expect(
    readFile(join(store.directory(f.workspace, fork.id), `${artifact.id}.html`)),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const simultaneous = await Promise.all(
    [1, 2].map(() => f.host.readVisualization(f.session.id, original.runId, artifact.id)),
  );
  expect(simultaneous).toEqual([html, html]);
  expect(await store.restore(directory, artifact.id, entries)).toBe(html);
  await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(directory, { recursive: true });
  await writeFile(file, "<p>legacy</p>");
  expect(await store.restore(directory, artifact.id, entries)).toBe(html);
  await expect(f.host.readVisualization(f.session.id, other.runId, artifact.id)).rejects.toThrow("not_found");
  for (const { entry } of entries) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    for (const part of entry.message.content)
      if (part.type === "toolCall" && part.id === "temperature-card") delete part.arguments.widget_code;
  }
  expect(await store.restore(directory, artifact.id, entries)).toBe("<p>legacy</p>");
  await writeFile(file, Buffer.alloc(256 * 1024 + 1));
  await expect(store.restore(directory, artifact.id, entries)).rejects.toThrow("无效的可视化文件");
  expect(f.server.requests).toHaveLength(3);
});
