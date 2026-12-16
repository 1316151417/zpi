import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { chunk, deferred, done, send } from "../../../tests/fake-server.ts";
import { writeVisualizations } from "../../../tests/helpers/visualizations.ts";
import { VisualizationStore } from "../src/main/visualization-store.ts";
import { fixture, run } from "./helpers/context-fixture.ts";
import { isolatedHistory } from "./helpers/history-reader.ts";

test("a normal write places a session file only in the referencing reply and survives a fork", async () => {
  const html = '<p title="摄氏度">🌡️ 15 °C</p>\n<script>const s = "a\\nb";</script>\n';
  let files: ReturnType<typeof writeVisualizations> = [];
  const finish = deferred();
  const f = await fixture(async (body, response, i) => {
    if (i === 0) {
      files = writeVisualizations(body, response, [html, "<p>unused</p>"]);
      return;
    }
    send(response, chunk({ content: i === 1 ? `温度演示\n\n${files[0].marker}\n\n演示结束` : "完成" }));
    if (i === 1) await finish.promise;
    done(response);
  });
  const id = f.session.id;
  const pending = run(f, "展示面板");
  try {
    const current = () => f.host.getSessionSnapshot(id).view.runs[0];
    await expect
      .poll(() => current()?.orderedBlocks.at(-1), { timeout: 5000 })
      .toMatchObject({
        type: "text",
        text: expect.stringContaining("演示结束"),
      });
    const live = current();
    expect(live.status).toBe("running");
    expect(await f.host.readVisualization(id, live.runId, files[0].path)).toBe(html);
    await expect(f.host.readVisualization(id, live.runId, files[1].path)).rejects.toThrow("not_found");
  } finally {
    finish.resolve();
    await pending;
  }
  await run(f, "仅用文字回答");
  const [first, second] = f.host.getSessionSnapshot(id).view.runs;
  expect(first.status).toBe("completed");
  expect(files).toHaveLength(2);
  const path = files[0].path;
  expect(await readFile(path, "utf8")).toBe(html);
  expect(await f.host.readVisualization(id, first.runId, path)).toBe(html);
  await expect(f.host.readVisualization(id, first.runId, files[1].path)).rejects.toThrow("not_found");
  await expect(f.host.readVisualization(id, second.runId, path)).rejects.toThrow("not_found");
  expect(await f.host.getChanges(id, first.runId, "stats")).toEqual([]);
  expect(await f.host.readPatch(id, first.runId, "operation:figure-0")).toContain("摄氏度");
  const index = isolatedHistory(f.host.sessionPath(id));
  await index.load();
  const search = index.searchIndexText();
  expect(search).toContain("温度演示\n\n演示结束");
  expect(search).not.toContain("摄氏度");
  expect(search).not.toContain(path);
  const fork = await f.host.forkSession(id, first.runId);
  await f.host.deleteSession(id);
  await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await f.host.readVisualization(fork.id, first.runId, path)).toBe(html);
});

test("only reads bounded UTF-8 fragments directly inside the session directory", async () => {
  const f = await fixture();
  const store = new VisualizationStore(join(f.dir, "visualizations"));
  const dir = store.directory(f.workspace, f.session.id);
  await mkdir(dir, { recursive: true });
  const path = join(dir, "demo.html");
  const other = store.directory(f.workspace, "other");
  await writeFile(path, "<div>OK</div>");
  await expect(store.read(other, path)).rejects.toThrow("not_found");
  await expect(store.read(dir, `${dir}/../demo.html`)).rejects.toThrow("invalid_input");
  await expect(store.read(dir, join(dir, "demo.js"))).rejects.toThrow("invalid_input");
  const link = join(dir, "link.html");
  await symlink(path, link);
  await expect(store.read(dir, link)).rejects.toThrow();
  for (const contents of [
    "  ",
    "<!-- demo -->\n<html>",
    Buffer.from([0xff]),
    Buffer.alloc(1024 * 1024 + 1),
  ]) {
    await writeFile(path, contents);
    await expect(store.read(dir, path)).rejects.toThrow();
  }
});
