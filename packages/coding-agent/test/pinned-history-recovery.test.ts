import { join } from "node:path";
import { emptyAssistant } from "@zpi-dev/ai";
import {
  openSessionDatabase,
  pinSideHistory,
  SessionManager,
  SqliteTranscriptStore,
  withTransaction,
} from "@zpi-dev/coding-agent";
import { expect, it } from "vitest";
import { fakeModel } from "../../../tests/fake-server.ts";
import { directory } from "./helpers/session-fixture.ts";

it.each(["user", "assistant"])(
  "recovers the first local %s entry against the pinned side chat tail",
  async (role) => {
    const cwd = await directory();
    const path = join(cwd, "db.sqlite");
    const db = openSessionDatabase(path);
    try {
      const header = {
        type: "session",
        version: 2,
        format: "zpi",
        id: "parent",
        cwd,
        timestamp: new Date().toISOString(),
      } as const;
      const parent = SqliteTranscriptStore.create(db, header, path);
      const parentId = SessionManager.fromStore(parent).appendMessage({
        role: "user",
        content: "inherited",
        timestamp: 1,
      });
      const snapshot = parent.snapshot();
      const child = SqliteTranscriptStore.create(
        db,
        { ...header, id: "child" },
        path,
        parent.sessionId,
        "selection_side_chat",
      );
      withTransaction(db, () =>
        pinSideHistory(child, parent.sessionId, {
          snapshot,
          artifacts: {},
          checkpoints: [{ seq: 0, config: parent.getStateAt(snapshot) }],
        }),
      );
      const manager = SessionManager.fromStore(child);
      expect(manager.getLastEntry()?.id).toBe(parentId);
      if (role === "user") {
        // The body is durable, but publication of the first child envelope fails.
        db.exec(`create trigger interrupt before insert on session_entry when new.type='zpi/transcript/message'
        begin select raise(abort, 'interrupted publication'); end`);
        expect(() => manager.appendMessage({ role, content: "local", timestamp: 2 })).toThrow(
          "interrupted publication",
        );
        db.exec("drop trigger interrupt");
      } else {
        await manager.beginAssistantStep(emptyAssistant(fakeModel("")));
        await manager.startAssistantTool({ type: "toolCall", id: "read", name: "read", arguments: {} }, 0);
      }
      const pid = role === "user" ? "$.zpiUnpublishedEntry.ownerPid" : "$.zpi.writingPid";
      expect(
        db
          .prepare("update message set data=json_set(data,?,2147483647) where session_id=?")
          .run(pid, child.sessionId).changes,
      ).toBe(1);
      child.recoverAssistantSteps();
      const entries = [...SessionManager.fromStore(child).iterateEntries()];
      expect(entries[1]).toMatchObject({
        parentId,
        message: role === "user" ? { role, content: "local" } : { role, stopReason: "aborted" },
      });
      if (role === "assistant")
        expect(entries[2]).toMatchObject({
          parentId: entries[1].id,
          message: { role: "toolResult", toolCallId: "read", isError: true },
        });
      expect(entries).toHaveLength(role === "user" ? 2 : 3);
      expect([...SessionManager.fromStore(child).iterateEntries()]).toEqual(entries);
      expect(parent.snapshot()).toEqual(snapshot);
      expect(db.prepare("select 1 from session_entry where type='zpi/pending_write'").get()).toBeUndefined();
    } finally {
      db.close();
    }
  },
);
