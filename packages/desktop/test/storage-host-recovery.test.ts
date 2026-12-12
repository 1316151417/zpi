import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { done } from "../../../tests/fake-server.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { isolatedHistory, readHistory, sessionStoreAt } from "./helpers/history-reader.ts";
import { cleanup, fixture } from "./helpers/host-fixture.ts";

it.each([false, true])(
  "recovers accepted input without replay when cache retention is stale=%s",
  async (stale) => {
    const f = await fixture((_, response) => done(response));
    const task = await f.host.createSession(f.a.id);
    const attachment = await f.host.importAttachment(task.id, "accepted.txt", Buffer.from("retain payload"));
    const unsent = await f.host.importAttachment(task.id, "unsent.txt", Buffer.from("discard draft cache"));
    if (!("path" in attachment)) throw new Error("Expected cached file attachment");
    // Emulate the pre-fix on-disk index: accepted facts exist but used is still false.
    const retention = stale ? vi.spyOn(f.host.attachments, "markUsed").mockResolvedValue() : undefined;
    const complete = f.settings.state.completeIntent.bind(f.settings.state);
    const failure = vi.spyOn(f.settings.state, "completeIntent").mockImplementation((id, finalize) => {
      if (
        f.settings.state
          .listIntents()
          .some((intent) => intent.operationId === id && intent.kind === "accept-input")
      )
        throw new Error("accept commit failed");
      complete(id, finalize);
    });
    await expect(
      f.host.startRun({ sessionId: task.id, text: "retain this input", attachments: [attachment.id] }),
    ).rejects.toThrow("accept commit failed");
    expect(f.server.requests).toHaveLength(0);
    expect(f.settings.state.listIntents()).toHaveLength(1);
    failure.mockRestore();
    retention?.mockRestore();
    await f.host.close();
    const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
    await reopened.init();
    cleanup.push(() => reopened.close());
    expect(f.settings.state.listIntents()).toEqual([]);
    expect(f.settings.state.getTask(task.id)).toMatchObject({ draft: false, status: "interrupted" });
    expect(reopened.getSessionSnapshot(task.id).view.runs).toHaveLength(1);
    expect(reopened.getSessionSnapshot(task.id).view.runs[0].userMessage).toBe("retain this input");
    expect(reopened.getSessionSnapshot(task.id).view.runs[0].attachments?.[0].id).toBe(attachment.id);
    expect((await reopened.readAttachment(task.id, attachment.id)).metadata.id).toBe(attachment.id);
    expect(await readFile(attachment.path, "utf8")).toBe("retain payload");
    await expect(reopened.readAttachment(task.id, unsent.id)).rejects.toThrow("附件不存在");
    expect(f.server.requests).toHaveLength(0);
  },
);

it.each([false, true])(
  "reconciles a stale attachment flag against the durable queue at startup (queued=%s)",
  async (queued) => {
    const f = await fixture((_, response) => done(response));
    const task = await f.host.createSession(f.a.id);
    await f.host.startRun({ sessionId: task.id, text: "first" });
    await f.host.activeRuns.get(task.id)?.done;
    const attachment = await f.host.importAttachment(task.id, "queued.txt", Buffer.from("queued payload"));
    if (!("path" in attachment)) throw new Error("Expected cached attachment");
    // The queue and cache index live in different stores. Simulate interruption between their writes.
    if (queued)
      f.settings.state.setQueue(task.id, {
        autoDrain: false,
        items: [
          {
            id: "queued",
            text: "use this attachment",
            attachments: [attachment],
            fileReferences: [],
            selection: { provider: "custom", modelId: "fake", reasoning: "none" },
            state: "queued",
          },
        ],
      });
    else await f.host.attachments.markQueued(task.id, [attachment.id], true);
    await f.host.close();
    const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
    await reopened.init();
    cleanup.push(() => reopened.close());
    if (queued) {
      expect(reopened.inputQueue.get(task.id).items[0]?.attachments).toEqual([attachment]);
      await reopened.attachments.remove(task.id, attachment.id);
      expect(await readFile(attachment.path, "utf8")).toBe("queued payload");
      expect((await reopened.readAttachment(task.id, attachment.id)).metadata.id).toBe(attachment.id);
      await reopened.inputQueue.resume(task.id);
      await reopened.activeRuns.get(task.id)?.done;
      expect(f.server.requests).toHaveLength(2);
      expect(JSON.stringify(f.server.requests[1])).toContain("queued payload");
      expect(reopened.inputQueue.get(task.id).items).toHaveLength(0);
    } else {
      await expect(reopened.readAttachment(task.id, attachment.id)).rejects.toThrow("附件不存在");
      await expect(readFile(attachment.path)).rejects.toMatchObject({ code: "ENOENT" });
      expect(f.server.requests).toHaveLength(1);
    }
  },
);

it.each(["missing", "incomplete"])(
  "repairs the %s attachment index from the durable queue and accepted run without replay",
  async (damage) => {
    const f = await fixture((_, response) => done(response));
    const task = await f.host.createSession(f.a.id);
    const add = async (name: string) => {
      const item = await f.host.importAttachment(task.id, `${name}.txt`, Buffer.from(`${name} payload`));
      if (!("path" in item)) throw new Error("Expected cached attachment");
      return item;
    };
    const sent = await add("accepted");
    const intact = await add("intact");
    await f.host.startRun({ sessionId: task.id, text: "first", attachments: [sent.id, intact.id] });
    await f.host.activeRuns.get(task.id)?.done;
    const queued = await add("queued");
    const unused = await add("unused");
    f.settings.state.setQueue(task.id, {
      autoDrain: false,
      items: [
        // An edit persists its recovery item before truncating the original run.
        {
          id: "editing",
          text: "edited",
          attachments: [sent],
          fileReferences: [],
          selection: { provider: "custom", modelId: "fake", reasoning: "none" },
          state: "queued",
        },
        {
          id: "queued",
          text: "next",
          attachments: [queued],
          fileReferences: [],
          selection: { provider: "custom", modelId: "fake", reasoning: "none" },
          state: "queued",
        },
      ],
    });
    await f.host.close();
    const index = join(f.dir, "agent", "attachments", task.id, "index.json");
    if (damage === "missing") await rm(index);
    else {
      const rows: { id: string }[] = JSON.parse(await readFile(index, "utf8"));
      await writeFile(
        index,
        JSON.stringify(
          rows
            .filter((item) => item.id !== queued.id)
            .map((item) => (item.id === sent.id ? { ...item, used: false } : item)),
        ),
      );
    }
    const restarted = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
    cleanup.push(() => restarted.close());
    await restarted.init();
    expect(f.server.requests).toHaveLength(1);
    await restarted.inputQueue.remove(task.id, "editing");
    for (const item of [sent, intact, queued]) {
      await restarted.attachments.remove(task.id, item.id);
      expect((await restarted.readAttachment(task.id, item.id)).metadata).toEqual(item);
      expect(await readFile(item.path, "utf8")).toBe(`${item.name.slice(0, -4)} payload`);
    }
    await expect(readFile(unused.path)).rejects.toMatchObject({ code: "ENOENT" });
    await restarted.inputQueue.resume(task.id);
    await restarted.activeRuns.get(task.id)?.done;
    expect(f.server.requests).toHaveLength(2);
    expect(JSON.stringify(f.server.requests[1])).toContain("queued payload");
    expect(restarted.inputQueue.get(task.id).items).toEqual([]);
  },
);

it("recovers older accepted attachment cache after a later run has completed", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  const attachment = await f.host.importAttachment(task.id, "older.txt", Buffer.from("older payload"));
  const unsent = await f.host.importAttachment(task.id, "unsent.txt", Buffer.from("unused payload"));
  const retention = vi.spyOn(f.host.attachments, "markUsed").mockResolvedValue();
  await f.host.startRun({ sessionId: task.id, text: "first", attachments: [attachment.id] });
  await f.host.activeRuns.get(task.id)?.done;
  retention.mockRestore();
  await f.host.startRun({ sessionId: task.id, text: "second" });
  await f.host.activeRuns.get(task.id)?.done;
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  await reopened.init();
  cleanup.push(() => reopened.close());
  expect((await reopened.readAttachment(task.id, attachment.id)).metadata.id).toBe(attachment.id);
  await expect(reopened.readAttachment(task.id, unsent.id)).rejects.toThrow("附件不存在");
  expect(reopened.getSessionSnapshot(task.id).view.runs).toHaveLength(2);
  expect(f.server.requests).toHaveLength(2);
});

it("retains legacy attachment cache when its owned transcript needs explicit repair", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  const attachment = await f.host.importAttachment(task.id, "accepted.txt", Buffer.from("repair payload"));
  const retention = vi.spyOn(f.host.attachments, "markUsed").mockResolvedValue();
  await f.host.startRun({ sessionId: task.id, text: "first", attachments: [attachment.id] });
  await f.host.activeRuns.get(task.id)?.done;
  retention.mockRestore();
  const transcript = f.host.sessionPath(task.id);
  await f.host.close();
  const store = sessionStoreAt(transcript);
  store.db.prepare("delete from session_entry where session_id=? and type='zpi/header'").run(task.id);
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  await reopened.init();
  cleanup.push(() => reopened.close());
  expect(reopened.listRecentSessions().find((item) => item.id === task.id)?.diagnostic).toBeTruthy();
  expect((await reopened.readAttachment(task.id, attachment.id)).metadata.id).toBe(attachment.id);
  expect(f.server.requests).toHaveLength(1);
});

it("does not accept or execute an input when retaining its attachment cache fails", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  const attachment = await f.host.importAttachment(task.id, "input.txt", Buffer.from("retry payload"));
  const failure = vi.spyOn(f.host.attachments, "markUsed").mockRejectedValue(new Error("cache write failed"));
  await expect(
    f.host.startRun({ sessionId: task.id, text: "retry me", attachments: [attachment.id] }),
  ).rejects.toThrow("cache write failed");
  failure.mockRestore();
  expect(f.settings.state.listIntents()).toEqual([]);
  expect(f.settings.state.getTask(task.id)?.draft).toBe(true);
  expect(f.host.getSessionSnapshot(task.id).view.runs).toEqual([]);
  expect((await f.host.readAttachment(task.id, attachment.id)).metadata.id).toBe(attachment.id);
  expect(f.server.requests).toHaveLength(0);
  await f.host.startRun({ sessionId: task.id, text: "retry me", attachments: [attachment.id] });
  await f.host.activeRuns.get(task.id)?.done;
  expect(f.server.requests).toHaveLength(1);
});

it("retains incomplete acceptance and blocks resubmission rather than running it again", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  const owner = f.host as unknown as {
    indexes: Map<string, import("../src/main/history-storage.ts").WorkerHistoryIndex>;
  };
  const index = owner.indexes.get(task.id);
  if (!index) throw new Error("Missing index fixture");
  const append = index.appendAsync.bind(index);
  const failure = vi.spyOn(index, "appendAsync").mockImplementation(async (entry) => {
    if (
      entry.type === "custom" &&
      entry.customType === "zpi.run" &&
      typeof entry.data === "object" &&
      entry.data !== null &&
      "phase" in entry.data &&
      entry.data.phase === "accepted"
    )
      throw new Error("accept marker failed");
    await append(entry);
  });
  await expect(f.host.startRun({ sessionId: task.id, text: "uncertain input" })).rejects.toThrow(
    "accept marker failed",
  );
  failure.mockRestore();
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  await reopened.init();
  cleanup.push(() => reopened.close());
  expect(f.settings.state.listIntents()[0].stage).toBe("blocked");
  await expect(reopened.startRun({ sessionId: task.id, text: "retry" })).rejects.toThrow("storage:");
  expect(f.server.requests).toHaveLength(0);
});

it("shares a single shutdown barrier across all task histories", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  await f.host.createSession(f.a.id);
  const db = new DatabaseSync(join(f.dir, "history.sqlite"));
  try {
    db.exec(
      "CREATE TRIGGER unexpected_flush BEFORE INSERT ON transcript_state BEGIN SELECT RAISE(ABORT,'unchanged projection was written'); END",
    );
    const index = f.host["indexes"].get(task.id);
    if (!index) throw new Error("Missing fixture history index");
    await index.flush();
    const requests = vi.spyOn(f.host["historyStorage"], "request");
    const first = f.host.close();
    expect(f.host.close()).toBe(first);
    await first;
    await f.host.close();
    expect(requests.mock.calls.map(([command]) => command.type)).toEqual(["close"]);
  } finally {
    db.close();
  }
});

it("does not resurrect an accepted queue item when a stale queue snapshot is saved", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  const queue = {
    autoDrain: true,
    items: [
      {
        id: "queued",
        state: "queued" as const,
        text: "send once",
        attachments: [],
        fileReferences: [],
        selection: { provider: "custom", modelId: "fake", reasoning: "none" as const },
      },
    ],
  };
  f.settings.state.setQueue(task.id, queue);
  const intent = {
    operationId: "accept",
    taskId: task.id,
    kind: "accept-input" as const,
    stage: "prepared" as const,
    targetFile: "task.jsonl",
    queueItemId: "queued",
    runId: "run",
  };
  f.settings.state.reserveQueuedInput(intent);
  f.settings.state.putIntent({ ...intent, stage: "durable", watermark: 42 });
  f.settings.state.completeQueuedInput("accept");
  f.settings.state.setQueue(task.id, queue);
  expect(f.settings.state.getQueue(task.id)?.items).toEqual([]);
  await f.host.deleteSession(task.id);
  expect(f.settings.state.acceptedInputIds(task.id).size).toBe(0);
  expect(f.settings.state.listIntents()).toEqual([]);
});

it("keeps a committed task deletion deleted when attachment cleanup fails", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  vi.spyOn(f.host.attachments, "deleteSession").mockRejectedValue(new Error("cleanup failed"));
  await expect(f.host.deleteSession(task.id)).resolves.toBeUndefined();
  expect(f.settings.state.getTask(task.id)).toBeUndefined();
  expect(f.host.listSessions(f.a.id).some((entry) => entry.id === task.id)).toBe(false);
  expect(() => f.host.renameSession(task.id, "resurrected")).toThrow();
  expect(f.settings.state.getTask(task.id)).toBeUndefined();
  expect(await readFile(join(f.dir, "agent", "logs", "error.log"), "utf8")).toContain(
    '"source":"session.delete.cleanup"',
  );
  await f.host.close();
  const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
  await reopened.init();
  cleanup.push(() => reopened.close());
  expect(reopened.listSessions(f.a.id)).toEqual([]);
});

it("retains the in-memory task when committing its deletion fails", async () => {
  const f = await fixture((_, response) => done(response));
  const task = await f.host.createSession(f.a.id);
  const before = f.settings.state.getTask(task.id);
  const attachments = vi.spyOn(f.host.attachments, "deleteSession");
  vi.spyOn(f.settings.state, "deleteTask").mockImplementation(() => {
    throw new Error("delete commit failed");
  });
  await expect(f.host.deleteSession(task.id)).rejects.toThrow("delete commit failed");
  expect(f.settings.state.getTask(task.id)).toEqual(before);
  expect(f.host.listSessions(f.a.id).some((entry) => entry.id === task.id)).toBe(true);
  expect(attachments).not.toHaveBeenCalled();
});

for (const failure of ["message write", "projection refresh"] as const) {
  it(`restores authoritative rows after a ${failure} failure during replacement`, async () => {
    const f = await fixture((_, response) => done(response));
    const task = await f.host.createSession(f.a.id);
    const index = f.host["indexes"].get(task.id)!;
    const locator = index.path;
    const old = readHistory(locator);
    const db =
      failure === "message write"
        ? sessionStoreAt(locator).db
        : new DatabaseSync(join(f.dir, "history.sqlite"));
    const table = failure === "message write" ? "message" : "transcript_entries";
    db.exec(
      `create trigger fail_replace before insert on ${table} begin select raise(abort,'replacement failed'); end`,
    );
    const entry = {
      type: "message" as const,
      id: "replacement",
      parentId: null,
      timestamp: new Date(1).toISOString(),
      message: { role: "user" as const, content: "replacement", timestamp: 1 },
    };
    await expect(index.replaceAsync(index.getHeader(), [entry])).rejects.toThrow("replacement failed");
    db.exec("drop trigger fail_replace");
    if (failure === "projection refresh") {
      db.close();
      await expect(f.host.close()).rejects.toThrow("replacement failed");
    } else await f.host.close();
    const reopened = new SessionHost(f.dir, f.settings, join(f.dir, "agent"));
    await reopened.init();
    cleanup.push(() => reopened.close());
    const restored = isolatedHistory(reopened.sessionPath(task.id));
    await restored.load();
    if (failure === "message write") expect(readHistory(locator)).toBe(old);
    else expect(restored.getTail(restored.snapshot())?.entry).toEqual(entry);
    expect(f.server.requests).toHaveLength(0);
  });
}
