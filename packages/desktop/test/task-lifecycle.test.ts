import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { readHistory, sessionStoreAt } from "./helpers/history-reader.ts";
import { cleanup, fixture } from "./helpers/host-fixture.ts";

it("cache failure before accepting a run preserves the draft and releases the running state", async () => {
  const f = await fixture((_, response) => {
    send(response, chunk({ content: "ok" }));
    done(response);
  });
  const id = (await f.host.createSession(f.a.id)).id;
  const markUsed = vi
    .spyOn(f.host.attachments, "markUsed")
    .mockRejectedValueOnce(new Error("attachment failure"));
  await expect(f.host.startRun({ sessionId: id, text: "first" })).rejects.toThrow("attachment failure");
  markUsed.mockRestore();
  expect(f.host.activeRuns.has(id)).toBe(false);
  const snapshot = f.host.getSessionSnapshot(id);
  expect(snapshot.session.draft).toBe(true);
  expect(snapshot.view.runs).toEqual([]);
  expect(f.server.requests).toHaveLength(0);
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"), undefined, undefined);
  await reopened.init();
  cleanup.push(() => reopened.close());
  expect(reopened.getSessionSnapshot(id).session.draft).toBe(true);
  expect(reopened.getSessionSnapshot(id).view.runs).toEqual([]);
  await reopened.startRun({ sessionId: id, text: "retry" });
  await reopened.activeRuns.get(id)?.done;
  expect(reopened.getSessionSnapshot(id).view.runs.at(-1)?.status).toBe("completed");
});

it("running tasks reject archive/restore/delete while metadata rename and pin preserve the conversation", async () => {
  const f = await fixture((_, response) => send(response, chunk({ content: "still running" })));
  const id = (await f.host.createSession(f.a.id)).id;
  const first = await f.host.startRun({ sessionId: id, text: "original input" });
  await expect.poll(() => f.host.getSessionSnapshot(id).view.runs[0].orderedBlocks.length).toBe(1);
  const before = f.host.getSessionSnapshot(id).view.runs;
  const file = f.host.sessionPath(id);
  const context = readHistory(file);
  f.host.renameSession(id, "手动任务名");
  f.host.setSessionPinned(id, true);
  expect(f.host.getSessionSnapshot(id).view.runs).toEqual(before);
  expect(readHistory(file)).toEqual(context);
  await expect(f.host.archiveSession(id)).rejects.toThrow("请先停止运行");
  await expect(f.host.restoreSession(id)).rejects.toThrow("请先停止运行");
  await expect(f.host.deleteSession(id)).rejects.toThrow("请先停止运行");
  expect(f.host.listRecentSessions()[0]).toMatchObject({ id, title: "手动任务名", status: "running" });
  await f.host.abortRun({ sessionId: id, runId: first.runId });
  expect(f.host.getSessionSnapshot(id).view.runs[0].status).toBe("aborted");
  expect(f.host.listRecentSessions()[0].title).toBe("手动任务名");
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"), undefined, undefined);
  await reopened.init();
  cleanup.push(() => reopened.close());
  expect(reopened.listRecentSessions()[0]).toMatchObject({ title: "手动任务名", status: "aborted" });
});

it("archive discards pending messages and restores task ownership without reviving a hidden project after restart", async () => {
  const f = await fixture((body, response) => {
    send(response, chunk({ content: "reply" }));
    const user = (body.messages as unknown as { role: string; content: string }[])
      .filter((m) => m.role === "user")
      .at(-1)?.content;
    if (user !== "hold") done(response);
  });
  const id = (await f.host.createSession(f.a.id)).id;
  const run = await f.host.submitInput({ sessionId: id, text: "hold" });
  if (!("runId" in run) || !run.runId) throw new Error("missing run");
  await expect.poll(() => f.server.requests.length).toBe(1);
  await f.host.submitInput({ sessionId: id, text: "never delivered" });
  await f.host.abortRun({ sessionId: id, runId: run.runId });
  await f.host.archiveSession(id);
  expect(f.host.getSessionSnapshot(id).view.queue?.items).toEqual([]);
  expect(f.host.listRecentSessions()).toEqual([]);
  expect(f.host.listArchivedSessions()[0]).toMatchObject({
    id,
    projectId: f.a.id,
    projectName: "a",
    archivedAt: expect.any(Number),
  });
  await expect(f.host.submitInput({ sessionId: id, text: "late input" })).rejects.toThrow("已归档");
  await expect(f.host.startRun({ sessionId: id, text: "late direct run" })).rejects.toThrow("已归档");
  await expect(f.host.inputQueue.resume(id)).rejects.toThrow("已归档");
  f.host.removeProject(f.a.id);
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"), undefined, undefined);
  await reopened.init();
  cleanup.push(() => reopened.close());
  await reopened.restoreSession(id);
  expect(reopened.listSessions(f.a.id)[0].id).toBe(id);
  expect(reopened.listProjects().some((p) => p.id === f.a.id)).toBe(false);
  expect(reopened.getSessionSnapshot(id).session.projectId).toBe(f.a.id);
  expect(reopened.getSessionSnapshot(id).view.queue?.items).toEqual([]);
  expect(f.server.requests).toHaveLength(1);
});

it("damaged tasks are listed for deletion, cannot restore, and deletion removes all task-owned storage", async () => {
  const f = await fixture((_, response) => {
    send(response, chunk({ content: "ok" }));
    done(response);
  });
  const id = (await f.host.createSession(f.a.id)).id;
  const file = f.host.sessionPath(id);
  await f.host.close();
  const attachments = join(f.dir, "agent", "attachments", id);
  const snapshots = join(f.dir, "agent", "tool-output", id);
  await mkdir(attachments, { recursive: true });
  await mkdir(snapshots, { recursive: true });
  await writeFile(join(snapshots, "before.txt"), "snapshot");
  const store = sessionStoreAt(file);
  store.db
    .prepare("UPDATE session_entry SET data=? WHERE session_id=? AND type='zpi/header'")
    .run("broken header", id);
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"), undefined, undefined);
  await reopened.init();
  cleanup.push(() => reopened.close());
  const record = reopened.listArchivedSessions().find((r) => r.id === id);
  expect(record?.diagnostic).toBeTruthy();
  await expect(reopened.restoreSession(id)).rejects.toThrow("只能删除");
  reopened.saveDraft(id, { text: "draft", selection: [1, 1], fileReferences: [], revision: 1 });
  await writeFile(join(attachments, "orphan.png"), "image");
  await reopened.deleteSession(id);
  expect(store.db.prepare("SELECT 1 FROM session WHERE id=?").get(id)).toBeUndefined();
  for (const path of [attachments, snapshots, join(f.dir, "drafts", `${id}.json`)])
    await expect(access(path)).rejects.toThrow();
  expect(reopened.listArchivedSessions()).toEqual([]);
  expect(f.settings.state.listProjects().some((p) => p.path === f.a.path)).toBe(true);
  expect(f.settings.state.getTask(id)).toBeUndefined();
  expect(f.settings.state.getDraft(id)).toBeUndefined();
});
