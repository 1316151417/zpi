import { join } from "node:path";
import { createAssistantMessageEventStream, emptyAssistant } from "@zpi-dev/ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  StaticResourceLoader,
} from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeConfig } from "../../../tests/fake-server.ts";
import { openSessionDatabase } from "../src/core/session-sqlite/database.ts";
import { SqliteTranscriptStore } from "../src/core/sqlite-transcript.ts";
import { storedRows } from "./helpers/session-database.ts";
import { directory } from "./helpers/session-fixture.ts";

it.each(["guide", "queue", "inbox"])(
  "publishes each %s input once across admission and consumption",
  async (mode) => {
    const cwd = await directory();
    const manager = SessionManager.create(cwd, join(cwd, "sessions"));
    const runtime = await ModelRuntime.create();
    runtime.registerProvider("fake", {
      models: [fakeConfig("")],
      streamSimple(model) {
        const events = createAssistantMessageEventStream();
        events.end({ ...emptyAssistant(model), content: [{ type: "text", text: "answer" }] });
        return events;
      },
    });
    const { session } = await createAgentSession({
      cwd,
      sessionManager: manager,
      modelRuntime: runtime,
      resourceLoader: new StaticResourceLoader(),
    });
    const options = { queueOnly: mode === "queue", fromInbox: mode === "inbox" };
    if (options.fromInbox) {
      // Desktop admits the queue item before attempting steer.
      for (const inputId of ["first", "second"]) {
        manager.admitInput({ role: "user", inputId, content: "same text", timestamp: 1 }, "guide");
      }
    }
    const published: string[] = [];
    let afterPromotion: boolean | undefined;
    session.subscribe((event) => {
      if (event.type !== "message_end" || event.message.role !== "user" || !event.message.inputId) return;
      published.push(event.message.inputId);
      if (event.message.inputId === "first" && afterPromotion === undefined) {
        afterPromotion = session.steer("late duplicate", { ...options, inputId: "first" });
      }
    });
    try {
      if (options.fromInbox) {
        // A cancelled turn leaves unconsumed inbox items with their owner. The
        // next turn may accept the same IDs again.
        const cancelled = session.prompt("stop before sending");
        expect(session.steer("same text", { ...options, inputId: "first" })).toBe(true);
        await Promise.all([session.abort(), cancelled]);
        expect(storedRows(manager)[4].map((row) => row.status)).toEqual(["admitted", "admitted"]);
      }
      const running = session.prompt("start", { inputId: "start" });
      const accepted = [
        session.steer("collides with original prompt", { ...options, inputId: "start" }),
        session.steer("same text", { ...options, inputId: "first" }),
        session.steer("same text", { ...options, inputId: "first" }),
        session.steer("changed payload", { ...options, inputId: "first", queueOnly: !options.queueOnly }),
        session.steer("same text", { ...options, inputId: "second" }),
      ];
      await running;
      expect(published).toEqual(["start", "first", "second"]);
      expect(accepted).toEqual([false, true, false, false, true]);
      expect(afterPromotion).toBe(false);
      const rows = storedRows(manager)[4];
      expect(rows).toHaveLength(3);
      expect(rows.find((row) => row.id === "first")).toMatchObject({
        status: "promoted",
        delivery: options.queueOnly ? "queue" : "guide",
      });
      const reopened = SessionManager.open(manager.getSessionFile() as string);
      const inputs = reopened
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "user" ? [entry.message.inputId] : [],
        );
      expect(inputs).toEqual(published);
    } finally {
      session.dispose();
    }
  },
);

it.each(["promoted", "cancelled"] as const)(
  "rolls back an append against an already %s input",
  async (status) => {
    const cwd = await directory();
    const path = join(cwd, "db.sqlite");
    const db = openSessionDatabase(path);
    try {
      const timestamp = new Date().toISOString();
      const store = SqliteTranscriptStore.create(
        db,
        {
          type: "session",
          version: 1,
          format: "zpi",
          id: "identity",
          timestamp,
          cwd,
        },
        path,
      );
      const message = { role: "user" as const, content: "original", inputId: "first", timestamp: 1 };
      store.admitInput(message, "queue");
      const first = { type: "message" as const, id: "first", parentId: null, timestamp, message };
      if (status === "promoted") store.append(first);
      else store.settleInputs(["first"], "cancelled");
      const before = store.snapshot();
      const parentId = status === "promoted" ? "first" : null;
      expect(() => store.append({ ...first, id: "duplicate", parentId })).toThrow(
        "Input ID already consumed",
      );
      expect(store.snapshot()).toEqual(before);
      expect(db.prepare("select status from session_input where id='first'").get()?.status).toBe(status);
      expect(db.prepare("select count(*) as n from message").get()?.n).toBe(status === "promoted" ? 1 : 0);
      // Imported user messages can have a client ID without a live admission.
      store.append({ ...first, id: "imported", parentId, message: { ...message, inputId: "imported" } });
      expect(store.snapshot().endSeq).toBe(before.endSeq + 1);
    } finally {
      db.close();
    }
  },
);
