import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { type DesktopEventEnvelope, reduceSession } from "@zpi-dev/ui";
import { expect, test, vi } from "vitest";
import { chunk, done, send } from "../../../tests/fake-server.ts";
import type { HistoryStorage } from "../src/main/history-storage.ts";
import { SessionHost } from "../src/main/session-host.ts";
import { readHistory, sessionStoreAt } from "./helpers/history-reader.ts";
import { cleanup, fixture } from "./helpers/host-fixture.ts";

test.each(["source", "task", "projection", "reply", "exit", "close"])(
  "editing rewinds the workspace exactly when the source commits (%s failure)",
  async (failure) => {
    const f = await fixture((_, response, i) => {
      if (i === 0) {
        send(
          response,
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "write",
                type: "function",
                function: { name: "write", arguments: JSON.stringify({ path: "notes", content: "agent" }) },
              },
            ],
          }),
        );
        done(response, "tool_calls");
      } else {
        send(response, chunk({ content: "complete" }));
        done(response);
      }
    });
    const file = join(f.a.path, "notes");
    await writeFile(file, "before");
    const { id } = await f.host.createSession(f.a.id);
    const { runId } = await f.host.startRun({ sessionId: id, text: "original-edit-token" });
    await f.host.activeRuns.get(id)?.done;
    expect(await readFile(file, "utf8")).toBe("agent");
    const index = await f.host.prepareHistory(id);
    const source = sessionStoreAt(index.path);
    const before = readHistory(index.path);
    const generation = source.generation();
    let projected = f.host.getSessionSnapshot(id).view;
    let reset: DesktopEventEnvelope["event"] | undefined;
    const unsubscribe = f.host.subscribe((event) => {
      if (event.event.type === "history_reset") reset = event.event;
      projected = reduceSession(projected, event);
    });
    const save = f.settings.state.upsertTask.bind(f.settings.state);
    const task = vi.spyOn(f.settings.state, "upsertTask");
    const truncate = index.truncateRunAsync.bind(index);
    const mutation = vi.spyOn(index, "truncateRunAsync");
    const committed = failure !== "source" && failure !== "task";
    if (failure === "source")
      source.db.exec(
        `CREATE TRIGGER fail_rewind BEFORE INSERT ON session_entry WHEN new.type='zpi/generation' BEGIN SELECT RAISE(ABORT, 'source failure'); END`,
      );
    if (failure === "task") {
      let failed = false;
      task.mockImplementation((value) => {
        if (
          !failed &&
          Object.hasOwn(value, "modelPerformanceTotals") &&
          value.modelPerformanceTotals === undefined
        ) {
          failed = true;
          throw new Error("task failure");
        }
        return save(value);
      });
    }
    if (failure === "projection") {
      const cache = new DatabaseSync(join(f.dir, "history.sqlite"));
      cache.exec(
        "CREATE TRIGGER fail_cache BEFORE INSERT ON transcript_state BEGIN SELECT RAISE(ABORT, 'projection failure'); END",
      );
      mutation.mockImplementationOnce(async (...args) => {
        try {
          return await truncate(...args);
        } finally {
          cache.exec("DROP TRIGGER fail_cache");
          cache.close();
        }
      });
    }
    if (failure === "reply" || failure === "exit" || failure === "close") {
      mutation.mockImplementationOnce(async (...args) => {
        await truncate(...args);
        if (failure === "exit") {
          const worker: Worker = Reflect.get(f.host, "historyStorage").worker;
          if (!worker) throw new Error("Missing worker");
          await worker.terminate();
        }
        if (failure === "close") {
          // Hold the reply while shutdown drains its other owners.
          const drained = Promise.withResolvers<void>();
          const plugins = f.host.plugins.close.bind(f.host.plugins);
          vi.spyOn(f.host.plugins, "close").mockImplementationOnce(async () => {
            await plugins();
            drained.resolve();
          });
          const writer: HistoryStorage = Reflect.get(f.host, "historyStorage");
          const closeWriter = vi.spyOn(writer, "close");
          const closing = f.host.close();
          await drained.promise;
          await setImmediate();
          expect.soft(closeWriter).not.toHaveBeenCalled();
          if (closeWriter.mock.calls.length) await closing;
        }
        throw new Error(`${failure} failure`);
      });
    }
    try {
      await expect(
        f.host.editUserMessage(id, runId, { text: "replacement", workspaceMode: "rewind" }),
      ).rejects.toThrow(`${failure} failure`);
      expect.soft(mutation).toHaveBeenCalledTimes(failure === "task" ? 0 : 1);
    } finally {
      unsubscribe();
      task.mockRestore();
      mutation.mockRestore();
    }
    expect.soft(source.generation() !== generation).toBe(committed);
    if (committed) expect.soft(readHistory(index.path)).not.toContain("original-edit-token");
    else expect.soft(readHistory(index.path)).toEqual(before);
    expect.soft(await readFile(file, "utf8")).toBe(committed ? "before" : "agent");
    const expected = committed ? [] : ["original-edit-token"];
    const queue = { autoDrain: false, items: [{ text: "replacement", state: "queued" }] };
    expect(f.settings.state.getQueue(id)).toMatchObject(queue);
    if (failure === "exit") {
      await expect(f.host.close()).rejects.toThrow("History worker exited");
    } else {
      if (committed) expect(reset).toMatchObject({ historyCursor: null });
      expect(projected.runs.map((run) => run.userMessage)).toEqual(expected);
      expect(projected.queue).toMatchObject(queue);
      if (failure !== "close")
        expect(f.host.getSessionSnapshot(id).view.runs.map((run) => run.userMessage)).toEqual(expected);
      await f.host.close();
    }
    const reopened = new SessionHost(f.dir, f.settings, f.dir);
    cleanup.push(() => reopened.close());
    await reopened.init();
    const view = reopened.getSessionSnapshot(id).view;
    expect(view.runs.map((run) => run.userMessage)).toEqual(expected);
    expect(view.queue).toMatchObject(queue);
    if (committed) expect(view.modelPerformance).toEqual({});
    else expect(view.modelPerformance).toMatchObject({ turns: 1 });
    expect(f.server.requests).toHaveLength(2);
    await reopened.startRun({ sessionId: id, text: "continue" });
    await reopened.activeRuns.get(id)?.done;
    expect(f.server.requests).toHaveLength(3);
    expect(JSON.stringify(f.server.requests.at(-1)?.messages).includes("original-edit-token")).toBe(
      !committed,
    );
  },
);
